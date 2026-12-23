use std::{
    collections::{BTreeMap, BTreeSet},
    fs::{self, OpenOptions},
    io::Write,
    path::{Component, Path, PathBuf},
    process::Command,
};

use anyhow::{Context, Result, bail};
use syn::{Attribute, Item};

#[derive(Debug, Clone, PartialEq, Eq)]
enum CandidateState {
    Eligible,
    AlreadyInline,
    Rejected(String),
}

#[derive(Debug, Clone)]
struct Candidate {
    selection: String,
    parent: PathBuf,
    child: Option<PathBuf>,
    attributes: Vec<String>,
    child_lines: Option<usize>,
    semicolon_offset: Option<usize>,
    child_source: Option<String>,
    state: CandidateState,
}

impl Candidate {
    fn rejected(selection: String, parent: PathBuf, reason: String) -> Self {
        Self {
            selection,
            parent,
            child: None,
            attributes: Vec::new(),
            child_lines: None,
            semicolon_offset: None,
            child_source: None,
            state: CandidateState::Rejected(reason),
        }
    }
}

pub(super) fn run(root: &Path, selections: &[String], apply: bool) -> Result<()> {
    if apply && selections.is_empty() {
        bail!(
            "--apply requires at least one explicit --module path/to/parent.rs::module_name selection"
        );
    }

    let candidates = if selections.is_empty() {
        discover_candidates(root)?
    } else {
        inspect_selections(root, selections)?
    };

    print_candidates(root, &candidates);
    if !apply {
        println!(
            "dry run: pass --apply with explicit --module selections to perform eligible transformations"
        );
        return Ok(());
    }

    let rejected = candidates
        .iter()
        .filter_map(|candidate| match &candidate.state {
            CandidateState::Rejected(reason) => Some(format!("{}: {reason}", candidate.selection)),
            CandidateState::Eligible | CandidateState::AlreadyInline => None,
        })
        .collect::<Vec<_>>();
    if !rejected.is_empty() {
        bail!(
            "no files changed because selected modules were rejected:\n{}",
            rejected.join("\n")
        );
    }

    let eligible = candidates
        .into_iter()
        .filter(|candidate| candidate.state == CandidateState::Eligible)
        .collect::<Vec<_>>();
    if eligible.is_empty() {
        println!("no changes: every selected module is already inline");
        return Ok(());
    }

    reject_dirty_targets(root, &eligible)?;
    apply_candidates(&eligible)?;
    println!("inlined {} external Rust module(s)", eligible.len());
    Ok(())
}

fn inspect_selections(root: &Path, selections: &[String]) -> Result<Vec<Candidate>> {
    let unique = selections.iter().cloned().collect::<BTreeSet<_>>();
    unique
        .into_iter()
        .map(|selection| inspect_selection(root, &selection))
        .collect()
}

fn inspect_selection(root: &Path, selection: &str) -> Result<Candidate> {
    let Some((parent_text, module_name)) = selection.rsplit_once("::") else {
        return Ok(Candidate::rejected(
            selection.to_owned(),
            root.to_owned(),
            "expected path/to/parent.rs::module_name".to_owned(),
        ));
    };
    let parent_relative = Path::new(parent_text);
    if !is_safe_relative_rust_path(parent_relative) || module_name.is_empty() {
        return Ok(Candidate::rejected(
            selection.to_owned(),
            root.join(parent_relative),
            "parent must be a workspace-relative .rs path without `..` components".to_owned(),
        ));
    }
    inspect_module(root, &root.join(parent_relative), module_name)
}

fn discover_candidates(root: &Path) -> Result<Vec<Candidate>> {
    let mut rust_files = Vec::new();
    collect_rust_files(&root.join("crates"), &mut rust_files)?;
    rust_files.sort();

    let mut selections = Vec::new();
    for parent in rust_files {
        let source = fs::read_to_string(&parent)
            .with_context(|| format!("failed to read {}", parent.display()))?;
        let Ok(file) = syn::parse_file(&source) else {
            continue;
        };
        for item in file.items {
            if let Item::Mod(item_mod) = item
                && item_mod.content.is_none()
            {
                selections.push(format!(
                    "{}::{}",
                    relative_path(root, &parent)?,
                    item_mod.ident
                ));
            }
        }
    }
    inspect_selections(root, &selections)
}

fn inspect_module(root: &Path, parent: &Path, module_name: &str) -> Result<Candidate> {
    let selection = format!("{}::{module_name}", relative_path(root, parent)?);
    let source = match fs::read_to_string(parent) {
        Ok(source) => source,
        Err(error) => {
            return Ok(Candidate::rejected(
                selection,
                parent.to_owned(),
                format!("failed to read parent: {error}"),
            ));
        }
    };
    let file = match syn::parse_file(&source) {
        Ok(file) => file,
        Err(error) => {
            return Ok(Candidate::rejected(
                selection,
                parent.to_owned(),
                format!("parent does not parse: {error}"),
            ));
        }
    };

    let matching = file
        .items
        .iter()
        .filter_map(|item| match item {
            Item::Mod(item_mod) if item_mod.ident == module_name => Some(item_mod),
            _ => None,
        })
        .collect::<Vec<_>>();
    if matching.is_empty() {
        return Ok(Candidate::rejected(
            selection,
            parent.to_owned(),
            "module declaration was not found (or is macro-generated)".to_owned(),
        ));
    }
    if matching.len() != 1 {
        return Ok(Candidate::rejected(
            selection,
            parent.to_owned(),
            "multiple declarations select this module".to_owned(),
        ));
    }
    let item_mod = matching[0];
    let attributes = attribute_names(&item_mod.attrs);
    if item_mod.content.is_some() {
        return Ok(Candidate {
            selection,
            parent: parent.to_owned(),
            child: None,
            attributes,
            child_lines: None,
            semicolon_offset: None,
            child_source: None,
            state: CandidateState::AlreadyInline,
        });
    }
    if item_mod
        .attrs
        .iter()
        .any(|attribute| attribute.path().is_ident("path"))
    {
        return Ok(Candidate::rejected(
            selection,
            parent.to_owned(),
            "#[path = ...] modules are path-sensitive".to_owned(),
        ));
    }

    let resolved = resolve_child(parent, module_name);
    if resolved.len() != 1 {
        let reason = if resolved.is_empty() {
            "no standard module.rs or module/mod.rs child exists"
        } else {
            "both module.rs and module/mod.rs exist"
        };
        return Ok(Candidate::rejected(
            selection,
            parent.to_owned(),
            reason.to_owned(),
        ));
    }
    let child = resolved[0].clone();
    let child_bytes =
        fs::read(&child).with_context(|| format!("failed to read child {}", child.display()))?;
    let child_source = match String::from_utf8(child_bytes) {
        Ok(source) => source,
        Err(_) => {
            return Ok(Candidate::rejected(
                selection,
                parent.to_owned(),
                "child is not UTF-8".to_owned(),
            ));
        }
    };
    if let Some(reason) = source_rejection_reason(parent, &child, &child_source) {
        return Ok(Candidate::rejected(selection, parent.to_owned(), reason));
    }
    let child_file = match syn::parse_file(&child_source) {
        Ok(file) => file,
        Err(error) => {
            return Ok(Candidate::rejected(
                selection,
                parent.to_owned(),
                format!("child does not parse: {error}"),
            ));
        }
    };
    if child_file
        .items
        .iter()
        .any(|item| matches!(item, Item::Mod(item_mod) if item_mod.content.is_none()))
    {
        return Ok(Candidate::rejected(
            selection,
            parent.to_owned(),
            "child has nested external modules; only leaf modules are eligible".to_owned(),
        ));
    }

    let semicolon = item_mod
        .semi
        .as_ref()
        .context("external module should have a semicolon")?;
    let semicolon_offset = line_column_offset(&source, semicolon.span.start())?;
    if source.as_bytes().get(semicolon_offset) != Some(&b';') {
        bail!("could not locate module semicolon for {selection}");
    }

    Ok(Candidate {
        selection,
        parent: parent.to_owned(),
        child: Some(child),
        attributes,
        child_lines: Some(child_source.lines().count()),
        semicolon_offset: Some(semicolon_offset),
        child_source: Some(child_source),
        state: CandidateState::Eligible,
    })
}

fn is_safe_relative_rust_path(path: &Path) -> bool {
    !path.as_os_str().is_empty()
        && path.extension().is_some_and(|extension| extension == "rs")
        && path
            .components()
            .all(|component| matches!(component, Component::Normal(_)))
}

fn resolve_child(parent: &Path, module_name: &str) -> Vec<PathBuf> {
    let file_name = parent.file_name().and_then(|name| name.to_str());
    let base = if matches!(file_name, Some("lib.rs" | "main.rs" | "mod.rs")) {
        parent.parent().unwrap_or_else(|| Path::new("")).to_owned()
    } else {
        parent.with_extension("")
    };
    [
        base.join(format!("{module_name}.rs")),
        base.join(module_name).join("mod.rs"),
    ]
    .into_iter()
    .filter(|path| path.is_file())
    .collect()
}

fn source_rejection_reason(parent: &Path, child: &Path, source: &str) -> Option<String> {
    if source.starts_with('\u{feff}') {
        return Some("child starts with a UTF-8 BOM".to_owned());
    }
    if source.starts_with("#!") && !source.starts_with("#![") {
        return Some("child starts with a shebang".to_owned());
    }
    if source
        .lines()
        .any(|line| line.trim_start().starts_with("#!["))
    {
        return Some("child has an inner attribute whose placement could change".to_owned());
    }
    let path_sensitive = [
        "include!(",
        "include_str!(",
        "include_bytes!(",
        "file!(",
        "line!(",
        "column!(",
    ];
    if let Some(found) = path_sensitive
        .iter()
        .find(|needle| source.contains(**needle))
    {
        return Some(format!(
            "child contains path/diagnostic-sensitive `{found}`"
        ));
    }
    if source.contains("#[macro_export]") {
        return Some("child contains #[macro_export]".to_owned());
    }
    let header = source
        .lines()
        .take(8)
        .collect::<Vec<_>>()
        .join("\n")
        .to_ascii_lowercase();
    if header.contains("@generated")
        || header.contains("automatically generated")
        || header.contains("do not edit")
    {
        return Some("child is marked as generated source".to_owned());
    }
    let has_platform_component = [parent, child].into_iter().any(|path| {
        path.components().any(|component| {
            let component = component.as_os_str().to_string_lossy().to_ascii_lowercase();
            [
                "ffi",
                "platform",
                "windows",
                "macos",
                "linux",
                "xinput",
                "raw_input",
                "native",
            ]
            .iter()
            .any(|marker| component.contains(marker))
        })
    });
    if source.contains("extern \"C\"") || source.contains("cfg(target_") || has_platform_component {
        return Some("FFI or platform modules require manual review and native CI".to_owned());
    }
    None
}

fn attribute_names(attributes: &[Attribute]) -> Vec<String> {
    attributes
        .iter()
        .map(|attribute| {
            attribute
                .path()
                .segments
                .iter()
                .map(|segment| segment.ident.to_string())
                .collect::<Vec<_>>()
                .join("::")
        })
        .collect()
}

fn line_column_offset(source: &str, location: proc_macro2::LineColumn) -> Result<usize> {
    let line_start = if location.line == 1 {
        0
    } else {
        source
            .match_indices('\n')
            .nth(location.line - 2)
            .map(|(offset, _)| offset + 1)
            .with_context(|| format!("source has no line {}", location.line))?
    };
    Ok(line_start + location.column)
}

fn reject_dirty_targets(root: &Path, candidates: &[Candidate]) -> Result<()> {
    let mut paths = BTreeSet::new();
    for candidate in candidates {
        paths.insert(relative_path(root, &candidate.parent)?);
        if let Some(child) = &candidate.child {
            paths.insert(relative_path(root, child)?);
        }
    }
    let output = Command::new("git")
        .args(["status", "--porcelain=v1", "--untracked-files=all", "--"])
        .args(&paths)
        .current_dir(root)
        .output()
        .context("failed to inspect target worktree state")?;
    if !output.status.success() {
        bail!("git status failed while checking selected modules");
    }
    let dirty = String::from_utf8(output.stdout).context("git status output was not UTF-8")?;
    if !dirty.trim().is_empty() {
        bail!(
            "selected modules overlap uncommitted edits; review or commit them before applying:\n{}",
            dirty.trim_end()
        );
    }
    Ok(())
}

fn apply_candidates(candidates: &[Candidate]) -> Result<()> {
    apply_candidates_with(candidates, stage_parent_write)
}

fn apply_candidates_with<F>(candidates: &[Candidate], stage: F) -> Result<()>
where
    F: Fn(&Path, &str) -> Result<PathBuf>,
{
    let mut by_parent: BTreeMap<PathBuf, Vec<&Candidate>> = BTreeMap::new();
    for candidate in candidates {
        by_parent
            .entry(candidate.parent.clone())
            .or_default()
            .push(candidate);
    }

    let mut staged = Vec::new();
    for (parent, candidates) in by_parent {
        let mut source = fs::read_to_string(&parent)
            .with_context(|| format!("failed to reread {}", parent.display()))?;
        let mut candidates = candidates;
        candidates.sort_by_key(|candidate| std::cmp::Reverse(candidate.semicolon_offset));
        for candidate in candidates {
            let offset = candidate
                .semicolon_offset
                .context("eligible candidate is missing its semicolon offset")?;
            let child_source = candidate
                .child_source
                .as_deref()
                .context("eligible candidate is missing its child source")?;
            let mut replacement = String::from(" {\n");
            replacement.push_str(child_source);
            if !child_source.ends_with('\n') {
                replacement.push('\n');
            }
            replacement.push('}');
            source.replace_range(offset..=offset, &replacement);
        }
        match stage(&parent, &source) {
            Ok(temporary) => staged.push((temporary, parent)),
            Err(error) => {
                for (temporary, _) in &staged {
                    let _ = fs::remove_file(temporary);
                }
                return Err(error);
            }
        }
    }

    for (temporary, parent) in &staged {
        fs::rename(temporary, parent).with_context(|| {
            format!(
                "failed to install staged parent {} over {}",
                temporary.display(),
                parent.display()
            )
        })?;
    }
    for candidate in candidates {
        let child = candidate
            .child
            .as_ref()
            .context("eligible candidate is missing its child path")?;
        fs::remove_file(child).with_context(|| {
            format!(
                "parent was updated but failed to remove {}",
                child.display()
            )
        })?;
    }
    Ok(())
}

fn stage_parent_write(parent: &Path, source: &str) -> Result<PathBuf> {
    let file_name = parent
        .file_name()
        .and_then(|name| name.to_str())
        .context("parent filename is not UTF-8")?;
    let temporary = parent.with_file_name(format!(
        ".{file_name}.inline-module-{}.tmp",
        std::process::id()
    ));
    let mut file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&temporary)
        .with_context(|| format!("failed to stage {}", temporary.display()))?;
    file.write_all(source.as_bytes())
        .with_context(|| format!("failed to write {}", temporary.display()))?;
    file.sync_all()
        .with_context(|| format!("failed to sync {}", temporary.display()))?;
    fs::set_permissions(&temporary, fs::metadata(parent)?.permissions())?;
    Ok(temporary)
}

fn print_candidates(root: &Path, candidates: &[Candidate]) {
    for candidate in candidates {
        let child = candidate
            .child
            .as_ref()
            .and_then(|path| relative_path(root, path).ok())
            .unwrap_or_else(|| "-".to_owned());
        let attributes = if candidate.attributes.is_empty() {
            "-".to_owned()
        } else {
            candidate.attributes.join(",")
        };
        let lines = candidate
            .child_lines
            .map_or_else(|| "-".to_owned(), |lines| lines.to_string());
        match &candidate.state {
            CandidateState::Eligible => println!(
                "eligible\t{}\tchild={child}\tlines={lines}\tattrs={attributes}",
                candidate.selection
            ),
            CandidateState::AlreadyInline => println!("already-inline\t{}", candidate.selection),
            CandidateState::Rejected(reason) => {
                println!("rejected\t{}\treason={reason}", candidate.selection)
            }
        }
    }
    let eligible = candidates
        .iter()
        .filter(|candidate| candidate.state == CandidateState::Eligible)
        .count();
    let rejected = candidates
        .iter()
        .filter(|candidate| matches!(candidate.state, CandidateState::Rejected(_)))
        .count();
    let inline = candidates.len() - eligible - rejected;
    println!(
        "summary\teligible={eligible}\trejected={rejected}\talready-inline={inline}\ttotal={}",
        candidates.len()
    );
}

fn collect_rust_files(directory: &Path, files: &mut Vec<PathBuf>) -> Result<()> {
    if !directory.is_dir() {
        return Ok(());
    }
    for entry in fs::read_dir(directory)
        .with_context(|| format!("failed to read directory {}", directory.display()))?
    {
        let entry = entry?;
        let path = entry.path();
        let file_type = entry.file_type()?;
        if file_type.is_dir() {
            collect_rust_files(&path, files)?;
        } else if file_type.is_file() && path.extension().is_some_and(|extension| extension == "rs")
        {
            files.push(path);
        }
    }
    Ok(())
}

fn relative_path(root: &Path, path: &Path) -> Result<String> {
    let relative = path
        .strip_prefix(root)
        .with_context(|| format!("{} is outside {}", path.display(), root.display()))?;
    Ok(relative
        .components()
        .map(|component| component.as_os_str().to_string_lossy())
        .collect::<Vec<_>>()
        .join("/"))
}

#[cfg(test)]
mod tests {
    use std::{
        env,
        process::Command,
        sync::atomic::{AtomicUsize, Ordering},
    };

    use super::*;

    static NEXT_DIRECTORY: AtomicUsize = AtomicUsize::new(0);

    struct TestWorkspace(PathBuf);

    impl TestWorkspace {
        fn new(name: &str) -> Self {
            let path = env::temp_dir().join(format!(
                "tungstn-xtask-{name}-{}-{}",
                std::process::id(),
                NEXT_DIRECTORY.fetch_add(1, Ordering::Relaxed)
            ));
            fs::create_dir_all(&path).expect("test workspace should be created");
            Self(path)
        }

        fn write(&self, relative: &str, source: &str) {
            let path = self.0.join(relative);
            fs::create_dir_all(path.parent().expect("fixture should have a parent"))
                .expect("fixture parent should be created");
            fs::write(path, source).expect("fixture should be written");
        }
    }

    impl Drop for TestWorkspace {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn resolves_standard_module_layouts_and_preserves_logical_module() {
        let workspace = TestWorkspace::new("layouts");
        workspace.write(
            "crates/example/src/lib.rs",
            "// retained comment\n#[cfg(test)]\npub(crate) mod checks;\nmod parent;\n",
        );
        workspace.write(
            "crates/example/src/checks.rs",
            concat!(
                "//! Local tests.\n",
                "use super::*;\n",
                "use super::super::shared;\n",
                "pub use super::helper as exposed;\n",
                "fn private_helper() {}\n",
                "#[test] fn stable_test_name() {}\n",
            ),
        );
        workspace.write("crates/example/src/parent.rs", "pub mod child;\n");
        workspace.write(
            "crates/example/src/parent/child/mod.rs",
            "pub fn value() {}\n",
        );

        let candidates = inspect_selections(
            &workspace.0,
            &[
                "crates/example/src/lib.rs::checks".to_owned(),
                "crates/example/src/parent.rs::child".to_owned(),
            ],
        )
        .expect("fixtures should be inspected");
        assert!(
            candidates
                .iter()
                .all(|candidate| candidate.state == CandidateState::Eligible)
        );
        assert_eq!(candidates[0].attributes, vec!["cfg"]);

        apply_candidates(&candidates).expect("eligible fixtures should be inlined");
        let root_source = fs::read_to_string(workspace.0.join("crates/example/src/lib.rs"))
            .expect("parent should remain");
        assert!(root_source.contains("// retained comment\n#[cfg(test)]\npub(crate) mod checks {"));
        assert!(root_source.contains("//! Local tests.\nuse super::*;"));
        assert!(root_source.contains("use super::super::shared;"));
        assert!(root_source.contains("pub use super::helper as exposed;"));
        assert!(root_source.contains("fn private_helper() {}"));
        assert!(root_source.contains("fn stable_test_name() {}"));
        assert!(!workspace.0.join("crates/example/src/checks.rs").exists());
        assert!(
            !workspace
                .0
                .join("crates/example/src/parent/child/mod.rs")
                .exists()
        );

        let repeated = inspect_selection(&workspace.0, "crates/example/src/lib.rs::checks")
            .expect("inlined module should still be inspectable");
        assert_eq!(repeated.state, CandidateState::AlreadyInline);
    }

    #[test]
    fn rejects_path_sensitive_generated_nested_and_platform_sources() {
        let workspace = TestWorkspace::new("rejections");
        let cases = [
            (
                "included",
                "include_str!(\"fixture.txt\");\n",
                "path/diagnostic-sensitive",
            ),
            (
                "generated",
                "// @generated; do not edit\npub fn value() {}\n",
                "generated",
            ),
            ("nested", "mod child;\n", "nested external"),
            (
                "platform",
                "#[cfg(target_os = \"linux\")]\npub fn value() {}\n",
                "FFI or platform",
            ),
            (
                "inner",
                "#![allow(dead_code)]\npub fn value() {}\n",
                "inner attribute",
            ),
        ];
        let declarations = cases
            .iter()
            .map(|(name, _, _)| format!("mod {name};"))
            .collect::<Vec<_>>()
            .join("\n");
        workspace.write("crates/example/src/lib.rs", &declarations);
        for (name, source, _) in cases {
            workspace.write(&format!("crates/example/src/{name}.rs"), source);
        }
        workspace.write("crates/example/src/nested/child.rs", "pub fn value() {}\n");

        for (name, _, expected) in cases {
            let candidate =
                inspect_selection(&workspace.0, &format!("crates/example/src/lib.rs::{name}"))
                    .expect("fixture should be inspected");
            let CandidateState::Rejected(reason) = candidate.state else {
                panic!("{name} should be rejected");
            };
            assert!(
                reason.contains(expected),
                "unexpected rejection for {name}: {reason}"
            );
        }
    }

    #[test]
    fn rejects_custom_paths_and_ambiguous_sources() {
        let workspace = TestWorkspace::new("paths");
        workspace.write(
            "crates/example/src/lib.rs",
            "#[path = \"custom.rs\"]\nmod custom;\nmod ambiguous;\n",
        );
        workspace.write("crates/example/src/custom.rs", "pub fn value() {}\n");
        workspace.write("crates/example/src/ambiguous.rs", "pub fn first() {}\n");
        workspace.write(
            "crates/example/src/ambiguous/mod.rs",
            "pub fn second() {}\n",
        );

        for (name, expected) in [
            ("custom", "path-sensitive"),
            ("ambiguous", "both module.rs"),
        ] {
            let candidate =
                inspect_selection(&workspace.0, &format!("crates/example/src/lib.rs::{name}"))
                    .expect("fixture should be inspected");
            assert!(
                matches!(candidate.state, CandidateState::Rejected(reason) if reason.contains(expected))
            );
        }
    }

    #[test]
    fn every_fail_closed_source_rule_rejects_without_editing() {
        let workspace = TestWorkspace::new("fail-closed");
        workspace.write(
            "crates/example/src/lib.rs",
            concat!(
                "mod bom;\n",
                "mod shebang;\n",
                "mod diagnostic;\n",
                "mod exported_macro;\n",
                "mod generated;\n",
                "mod non_utf8;\n",
                "#[cfg(unix)] mod duplicate;\n",
                "#[cfg(windows)] mod duplicate;\n",
                "make_module!(macro_generated);\n",
            ),
        );
        workspace.write("crates/example/src/bom.rs", "\u{feff}pub fn value() {}\n");
        workspace.write(
            "crates/example/src/shebang.rs",
            "#!/usr/bin/env rustx\npub fn value() {}\n",
        );
        workspace.write(
            "crates/example/src/diagnostic.rs",
            "pub const LINE: u32 = line!();\n",
        );
        workspace.write(
            "crates/example/src/exported_macro.rs",
            "#[macro_export]\nmacro_rules! exported { () => {}; }\n",
        );
        workspace.write(
            "crates/example/src/generated.rs",
            "// Automatically generated. Do not edit.\npub fn value() {}\n",
        );
        let non_utf8 = workspace.0.join("crates/example/src/non_utf8.rs");
        fs::write(&non_utf8, [0xff, 0xfe]).expect("non-UTF-8 fixture should be written");
        workspace.write("crates/example/src/duplicate.rs", "pub fn value() {}\n");

        let expectations = [
            ("bom", "BOM"),
            ("shebang", "shebang"),
            ("diagnostic", "path/diagnostic-sensitive"),
            ("exported_macro", "macro_export"),
            ("generated", "generated"),
            ("non_utf8", "not UTF-8"),
            ("duplicate", "multiple declarations"),
            ("macro_generated", "macro-generated"),
        ];
        for (name, expected) in expectations {
            let candidate =
                inspect_selection(&workspace.0, &format!("crates/example/src/lib.rs::{name}"))
                    .expect("fixture should be inspected");
            let CandidateState::Rejected(reason) = candidate.state else {
                panic!("{name} should be rejected");
            };
            assert!(
                reason.contains(expected),
                "unexpected rejection for {name}: {reason}"
            );
        }
        assert_eq!(
            fs::read(non_utf8).expect("rejected source should remain"),
            [0xff, 0xfe]
        );
    }

    #[test]
    fn rejects_platform_paths_even_without_platform_cfg_in_the_source() {
        let workspace = TestWorkspace::new("platform-path");
        workspace.write("crates/example/src/linux_portal.rs", "mod session;\n");
        workspace.write(
            "crates/example/src/linux_portal/session.rs",
            "pub fn value() {}\n",
        );

        let candidate =
            inspect_selection(&workspace.0, "crates/example/src/linux_portal.rs::session")
                .expect("fixture should be inspected");
        assert!(matches!(
            candidate.state,
            CandidateState::Rejected(reason) if reason.contains("FFI or platform")
        ));
    }

    #[test]
    fn dirty_targets_are_rejected_before_application() {
        let workspace = TestWorkspace::new("dirty");
        workspace.write("crates/example/src/lib.rs", "mod child;\n");
        workspace.write("crates/example/src/child.rs", "pub fn value() {}\n");
        let git = |arguments: &[&str]| {
            let status = Command::new("git")
                .args(arguments)
                .current_dir(&workspace.0)
                .status()
                .expect("git should run");
            assert!(status.success(), "git {arguments:?} should succeed");
        };
        git(&["init", "--quiet"]);
        git(&["add", "."]);
        workspace.write(
            "crates/example/src/child.rs",
            "pub fn value() { println!(\"dirty\"); }\n",
        );
        let candidate = inspect_selection(&workspace.0, "crates/example/src/lib.rs::child")
            .expect("fixture should be inspected");

        let error = reject_dirty_targets(&workspace.0, &[candidate])
            .expect_err("dirty target should be rejected");
        assert!(error.to_string().contains("overlap uncommitted edits"));
    }

    #[test]
    fn failed_parent_write_never_deletes_the_child() {
        let workspace = TestWorkspace::new("failed-write");
        workspace.write("crates/example/src/lib.rs", "mod child;\n");
        workspace.write("crates/example/src/child.rs", "pub fn value() {}\n");
        let candidate = inspect_selection(&workspace.0, "crates/example/src/lib.rs::child")
            .expect("fixture should be inspected");

        let result = apply_candidates_with(&[candidate], |_, _| bail!("simulated write failure"));
        assert!(result.is_err());
        assert!(workspace.0.join("crates/example/src/child.rs").exists());
        assert_eq!(
            fs::read_to_string(workspace.0.join("crates/example/src/lib.rs"))
                .expect("parent should remain unchanged"),
            "mod child;\n"
        );
    }

    #[test]
    fn selection_order_and_duplicates_are_deterministic() {
        let workspace = TestWorkspace::new("deterministic");
        workspace.write("crates/example/src/lib.rs", "mod alpha;\nmod beta;\n");
        workspace.write("crates/example/src/alpha.rs", "pub fn alpha() {}\n");
        workspace.write("crates/example/src/beta.rs", "pub fn beta() {}\n");
        let candidates = inspect_selections(
            &workspace.0,
            &[
                "crates/example/src/lib.rs::beta".to_owned(),
                "crates/example/src/lib.rs::alpha".to_owned(),
                "crates/example/src/lib.rs::beta".to_owned(),
            ],
        )
        .expect("fixtures should be inspected");
        assert_eq!(
            candidates
                .iter()
                .map(|candidate| {
                    candidate
                        .selection
                        .rsplit_once("::")
                        .expect("inspected selections should contain a module separator")
                        .1
                })
                .collect::<Vec<_>>(),
            vec!["alpha", "beta"]
        );
    }
}
