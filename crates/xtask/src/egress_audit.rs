//! Layer 1B static Rust outbound-network centralization and telemetry-crate audit.
//!
//! Enforces two workspace invariants during `cargo xtask check-rust --only lint`:
//! 1. Only `tungstn-core` may declare non-dev dependencies on outbound network crates.
//! 2. `Cargo.lock` must not contain any telemetry, analytics, or crash-reporting crates.

use std::{
    collections::{BTreeMap, BTreeSet},
    fs,
    path::{Path, PathBuf},
};

use anyhow::{Context, Result, bail};

const ALLOWED_OUTBOUND_CRATE: &str = "tungstn-core";

/// Outbound network crates restricted to `tungstn-core` for non-dev dependencies.
const OUTBOUND_NETWORK_CRATES: &[&str] = &[
    "reqwest",
    "hyper",
    "hyper-util",
    "hyper-rustls",
    "ureq",
    "surf",
    "isahc",
    "attohttpc",
    "curl",
    "awc",
    "tokio-tungstenite",
    "tungstenite",
    "livekit",
    "livekit-net",
    "livekit-signaling",
    "hickory-resolver",
    "trust-dns-resolver",
    "matrix-sdk",
    "matrix-sdk-base",
    "matrix-sdk-ui",
];

/// Telemetry, analytics, and crash-reporting crates forbidden anywhere in `Cargo.lock`.
/// Keep synchronized with `desktop/scripts/check-network-egress.mjs`.
const DENIED_CARGO_TELEMETRY_EXACT: &[&str] = &[
    "airbrake",
    "amplitude",
    "amplitude-rs",
    "appinsights",
    "aptabase",
    "bugsnag",
    "countly",
    "crash-handler-sentry",
    "datadog-apm",
    "datadog-tracing",
    "dd-trace",
    "ga4-mp",
    "google-analytics",
    "honeybadger",
    "launchdarkly-sdk",
    "launchdarkly-server-sdk",
    "logrocket",
    "matomo",
    "measurement-protocol",
    "mixpanel",
    "mixpanel-rs",
    "newrelic",
    "opentelemetry-datadog",
    "opentelemetry-http",
    "opentelemetry-jaeger",
    "opentelemetry-otlp",
    "opentelemetry-prometheus",
    "opentelemetry-proto",
    "opentelemetry-sdk",
    "opentelemetry-stdout",
    "opentelemetry-zipkin",
    "plausible",
    "posthog",
    "posthog-core",
    "posthog-rs",
    "raygun",
    "rollbar",
    "rudderanalytics",
    "segment",
    "segment-analytics",
    "sentry",
    "snowplow",
    "statsig",
    "tauri-plugin-aptabase",
    "telemetrydeck",
    "tracing-opentelemetry",
];

const DENIED_CARGO_TELEMETRY_PREFIXES: &[&str] = &["sentry-"];

pub(crate) fn run(root: &Path) -> Result<()> {
    let mut violations = audit_workspace_manifests(root)?;
    let cargo_lock_path = root.join("Cargo.lock");
    let cargo_lock_text = fs::read_to_string(&cargo_lock_path)
        .with_context(|| format!("failed to read {}", cargo_lock_path.display()))?;
    violations.extend(audit_cargo_lock_str(&cargo_lock_text)?);

    if !violations.is_empty() {
        bail!(
            "Rust egress/telemetry audit failed:\n{}",
            violations.join("\n")
        );
    }

    Ok(())
}

fn normalize_crate_name(name: &str) -> String {
    name.trim().to_ascii_lowercase().replace('_', "-")
}

fn is_outbound_network_crate(name: &str) -> bool {
    let normalized = normalize_crate_name(name);
    OUTBOUND_NETWORK_CRATES.contains(&normalized.as_str())
}

fn is_denied_telemetry_crate(name: &str) -> bool {
    let normalized = normalize_crate_name(name);
    DENIED_CARGO_TELEMETRY_EXACT.contains(&normalized.as_str())
        || DENIED_CARGO_TELEMETRY_PREFIXES
            .iter()
            .any(|prefix| normalized.starts_with(prefix))
}

fn audit_workspace_manifests(root: &Path) -> Result<Vec<String>> {
    let root_manifest_path = root.join("Cargo.toml");
    let root_content = fs::read_to_string(&root_manifest_path)
        .with_context(|| format!("failed to read {}", root_manifest_path.display()))?;
    let root_parsed =
        parse_manifest(&root_content).with_context(|| "failed to parse root Cargo.toml")?;

    let workspace_deps = root_parsed.workspace_dep_packages();
    let member_manifests = discover_workspace_manifests(root, &root_parsed)?;

    let mut violations = Vec::new();
    let mut saw_allowed_core = false;
    let mut audited_root = false;

    for manifest_path in member_manifests {
        if manifest_path == root_manifest_path {
            audited_root = true;
        }
        check_manifest_file(
            root,
            &manifest_path,
            &workspace_deps,
            &mut saw_allowed_core,
            &mut violations,
        )?;
    }

    // Even if root Cargo.toml is a virtual workspace (not listed in members),
    // fail closed if it declares any direct non-dev outbound dependencies.
    if !audited_root && (!root_parsed.non_dev_deps.is_empty() || root_parsed.package_name.is_some())
    {
        check_parsed_manifest(
            "Cargo.toml",
            "",
            &root_parsed,
            &workspace_deps,
            &mut saw_allowed_core,
            &mut violations,
        );
    }

    if !saw_allowed_core {
        bail!("expected `{ALLOWED_OUTBOUND_CRATE}` manifest in workspace members");
    }

    Ok(violations)
}

fn check_manifest_file(
    root: &Path,
    manifest_path: &Path,
    workspace_deps: &BTreeMap<String, String>,
    saw_allowed_core: &mut bool,
    violations: &mut Vec<String>,
) -> Result<()> {
    let dir_name = manifest_path
        .parent()
        .and_then(|parent| parent.file_name())
        .and_then(|name| name.to_str())
        .unwrap_or("");
    let rel = manifest_path
        .strip_prefix(root)
        .unwrap_or(manifest_path)
        .display()
        .to_string()
        .replace('\\', "/");
    let content =
        fs::read_to_string(manifest_path).with_context(|| format!("failed to read {rel}"))?;
    let parsed = parse_manifest(&content).with_context(|| format!("failed to parse {rel}"))?;
    if parsed.package_name.is_none() {
        bail!("{rel}: missing [package].name");
    }
    check_parsed_manifest(
        &rel,
        dir_name,
        &parsed,
        workspace_deps,
        saw_allowed_core,
        violations,
    );
    Ok(())
}

fn check_parsed_manifest(
    rel: &str,
    dir_name: &str,
    parsed: &ParsedManifest,
    workspace_deps: &BTreeMap<String, String>,
    saw_allowed_core: &mut bool,
    violations: &mut Vec<String>,
) {
    let pkg_name = parsed.package_name.as_deref().unwrap_or("<workspace-root>");
    let is_approved_core = parsed.package_name.is_some()
        && normalize_crate_name(pkg_name) == ALLOWED_OUTBOUND_CRATE
        && normalize_crate_name(dir_name) == ALLOWED_OUTBOUND_CRATE;
    if is_approved_core {
        *saw_allowed_core = true;
        return;
    }

    for dep in &parsed.non_dev_deps {
        let resolved_package = dep.resolve_package_name(workspace_deps);
        if is_outbound_network_crate(&resolved_package) {
            let alias_note =
                if normalize_crate_name(&dep.alias) != normalize_crate_name(&resolved_package) {
                    format!(" (aliased as `{}`)", dep.alias)
                } else {
                    String::new()
                };
            violations.push(format!(
                "{rel}: crate `{pkg_name}` declares non-dev outbound network dependency `{resolved_package}`{alias_note}; only `{ALLOWED_OUTBOUND_CRATE}` may depend on outbound network crates"
            ));
        }
    }
}

fn discover_workspace_manifests(root: &Path, root_parsed: &ParsedManifest) -> Result<Vec<PathBuf>> {
    let mut excluded_dirs = BTreeSet::new();
    for pattern in &root_parsed.workspace_exclude {
        expand_pattern_dirs(root, pattern, &mut excluded_dirs)?;
    }

    let mut manifests = BTreeSet::new();
    for pattern in &root_parsed.workspace_members {
        let mut dirs = BTreeSet::new();
        expand_pattern_dirs(root, pattern, &mut dirs)?;
        for dir in dirs {
            if is_excluded_dir(&dir, &excluded_dirs) {
                continue;
            }
            let manifest = dir.join("Cargo.toml");
            if manifest.is_file() {
                manifests.insert(manifest);
            }
        }
    }

    if manifests.is_empty() {
        bail!(
            "no workspace member manifests found from [workspace].members in {}",
            root.join("Cargo.toml").display()
        );
    }

    Ok(manifests.into_iter().collect())
}

fn is_excluded_dir(dir: &Path, excluded_dirs: &BTreeSet<PathBuf>) -> bool {
    excluded_dirs
        .iter()
        .any(|excluded| dir == excluded || dir.starts_with(excluded))
}

fn expand_pattern_dirs(root: &Path, pattern: &str, out: &mut BTreeSet<PathBuf>) -> Result<()> {
    let normalized = pattern.trim().replace('\\', "/");
    let trimmed = normalized
        .strip_prefix("./")
        .unwrap_or(&normalized)
        .trim_end_matches('/');
    if trimmed.is_empty() || trimmed == "." {
        out.insert(root.to_path_buf());
        return Ok(());
    }
    let segments: Vec<&str> = trimmed
        .split('/')
        .filter(|segment| !segment.is_empty() && *segment != ".")
        .collect();
    expand_segments(root, &segments, out)
}

fn expand_segments(dir: &Path, segments: &[&str], out: &mut BTreeSet<PathBuf>) -> Result<()> {
    let Some((first, rest)) = segments.split_first() else {
        if dir.is_dir() {
            out.insert(dir.to_path_buf());
        }
        return Ok(());
    };

    if *first == "**" {
        expand_segments(dir, rest, out)?;
        for child in child_directories(dir)? {
            expand_segments(&child, segments, out)?;
        }
        return Ok(());
    }

    if first.contains('*') || first.contains('?') {
        for child in child_directories(dir)? {
            let Some(name) = child.file_name().and_then(|value| value.to_str()) else {
                continue;
            };
            if wildcard_match(first, name) {
                expand_segments(&child, rest, out)?;
            }
        }
        return Ok(());
    }

    let next = dir.join(first);
    if next.is_dir() {
        expand_segments(&next, rest, out)?;
    }
    Ok(())
}

fn child_directories(dir: &Path) -> Result<Vec<PathBuf>> {
    if !dir.is_dir() {
        return Ok(Vec::new());
    }
    let mut dirs = Vec::new();
    for entry in fs::read_dir(dir).with_context(|| format!("failed to read {}", dir.display()))? {
        let entry = entry.with_context(|| format!("failed to scan {}", dir.display()))?;
        let path = entry.path();
        if !path.is_dir() {
            continue;
        }
        let skip = entry
            .file_name()
            .to_str()
            .is_some_and(|name| matches!(name, ".git" | "target" | "node_modules"));
        if !skip {
            dirs.push(path);
        }
    }
    dirs.sort();
    Ok(dirs)
}

fn wildcard_match(pattern: &str, text: &str) -> bool {
    let p: Vec<char> = pattern.chars().collect();
    let t: Vec<char> = text.chars().collect();
    let (mut pi, mut ti) = (0, 0);
    let mut star_idx: Option<usize> = None;
    let mut match_idx = 0;

    while ti < t.len() {
        if pi < p.len() && (p[pi] == '?' || p[pi] == t[ti]) {
            pi += 1;
            ti += 1;
        } else if pi < p.len() && p[pi] == '*' {
            star_idx = Some(pi);
            match_idx = ti;
            pi += 1;
        } else if let Some(star) = star_idx {
            pi = star + 1;
            match_idx += 1;
            ti = match_idx;
        } else {
            return false;
        }
    }

    while pi < p.len() && p[pi] == '*' {
        pi += 1;
    }
    pi == p.len()
}

#[derive(Debug, Default)]
struct DepRecord {
    explicit_package: Option<String>,
    workspace: bool,
}

#[derive(Debug, Eq, PartialEq)]
struct DeclaredDep {
    alias: String,
    explicit_package: Option<String>,
    workspace: bool,
}

impl DeclaredDep {
    fn resolve_package_name(&self, workspace_deps: &BTreeMap<String, String>) -> String {
        if let Some(ref explicit) = self.explicit_package {
            return explicit.clone();
        }
        if self.workspace
            && let Some(resolved) = workspace_deps.get(&normalize_crate_name(&self.alias))
        {
            return resolved.clone();
        }
        self.alias.clone()
    }
}

#[derive(Debug)]
struct ParsedManifest {
    package_name: Option<String>,
    non_dev_deps: Vec<DeclaredDep>,
    workspace_members: Vec<String>,
    workspace_exclude: Vec<String>,
    workspace_deps: Vec<DeclaredDep>,
}

impl ParsedManifest {
    fn workspace_dep_packages(&self) -> BTreeMap<String, String> {
        let mut map = BTreeMap::new();
        for dep in &self.workspace_deps {
            let resolved = dep
                .explicit_package
                .clone()
                .unwrap_or_else(|| dep.alias.clone());
            map.insert(normalize_crate_name(&dep.alias), resolved);
        }
        map
    }
}

#[derive(Debug)]
enum ManifestSection {
    Root,
    Package,
    Workspace,
    WorkspaceDeps(usize),
    SingleWorkspaceDep { table_id: usize, alias: String },
    NonDevDeps(usize),
    SingleNonDevDep { table_id: usize, alias: String },
    TargetTable(usize),
    TargetRoot(usize),
    Other,
}

fn parse_manifest(content: &str) -> Result<ParsedManifest> {
    let statements = collect_toml_statements(content);
    let mut section = ManifestSection::Root;
    let mut next_table_id: usize = 0;
    let mut package_name: Option<String> = None;
    let mut workspace_members = Vec::new();
    let mut workspace_exclude = Vec::new();
    let mut non_dev_deps: BTreeMap<(usize, String), DepRecord> = BTreeMap::new();
    let mut workspace_deps: BTreeMap<(usize, String), DepRecord> = BTreeMap::new();

    for statement in statements {
        let trimmed = statement.trim();
        if trimmed.is_empty() {
            continue;
        }

        if let Some(header) = parse_table_header(trimmed) {
            next_table_id += 1;
            section = classify_section(&header, next_table_id);
            match &section {
                ManifestSection::SingleNonDevDep { table_id, alias } => {
                    non_dev_deps.entry((*table_id, alias.clone())).or_default();
                }
                ManifestSection::SingleWorkspaceDep { table_id, alias } => {
                    workspace_deps
                        .entry((*table_id, alias.clone()))
                        .or_default();
                }
                _ => {}
            }
            continue;
        }

        let Some((lhs, rhs)) = split_top_level_assignment(trimmed) else {
            continue;
        };
        let key_segments = parse_key_path(lhs);
        if key_segments.is_empty() {
            continue;
        }
        let rhs = rhs.trim();

        match &section {
            ManifestSection::Root => handle_root_assignment(
                &key_segments,
                rhs,
                &mut package_name,
                &mut workspace_members,
                &mut workspace_exclude,
                &mut non_dev_deps,
                &mut workspace_deps,
            ),
            ManifestSection::Package => {
                if key_segments.len() == 1 && key_segments[0] == "name" {
                    package_name = parse_toml_string_literal(rhs);
                }
            }
            ManifestSection::Workspace => handle_workspace_assignment(
                &key_segments,
                rhs,
                &mut workspace_members,
                &mut workspace_exclude,
                &mut workspace_deps,
            ),
            ManifestSection::WorkspaceDeps(table_id) => {
                record_dep_assignment(*table_id, &key_segments, rhs, &mut workspace_deps);
            }
            ManifestSection::SingleWorkspaceDep { table_id, alias } => {
                record_single_dep_field(*table_id, alias, &key_segments, rhs, &mut workspace_deps);
            }
            ManifestSection::NonDevDeps(table_id) => {
                record_dep_assignment(*table_id, &key_segments, rhs, &mut non_dev_deps);
            }
            ManifestSection::SingleNonDevDep { table_id, alias } => {
                record_single_dep_field(*table_id, alias, &key_segments, rhs, &mut non_dev_deps);
            }
            ManifestSection::TargetTable(table_id) => {
                if key_segments.len() >= 2 && is_non_dev_dep_table(&key_segments[1]) {
                    record_dep_table_or_path(*table_id, &key_segments[2..], rhs, &mut non_dev_deps);
                }
            }
            ManifestSection::TargetRoot(table_id) => {
                if is_non_dev_dep_table(&key_segments[0]) {
                    record_dep_table_or_path(*table_id, &key_segments[1..], rhs, &mut non_dev_deps);
                }
            }
            ManifestSection::Other => {}
        }
    }

    Ok(ParsedManifest {
        package_name,
        non_dev_deps: finalize_deps(non_dev_deps),
        workspace_members,
        workspace_exclude,
        workspace_deps: finalize_deps(workspace_deps),
    })
}

fn handle_root_assignment(
    key_segments: &[String],
    rhs: &str,
    package_name: &mut Option<String>,
    workspace_members: &mut Vec<String>,
    workspace_exclude: &mut Vec<String>,
    non_dev_deps: &mut BTreeMap<(usize, String), DepRecord>,
    workspace_deps: &mut BTreeMap<(usize, String), DepRecord>,
) {
    match key_segments[0].as_str() {
        "package" if key_segments.len() == 2 && key_segments[1] == "name" => {
            *package_name = parse_toml_string_literal(rhs);
        }
        "workspace" if key_segments.len() >= 2 => {
            handle_workspace_assignment(
                &key_segments[1..],
                rhs,
                workspace_members,
                workspace_exclude,
                workspace_deps,
            );
        }
        "dependencies" | "build-dependencies" => {
            record_dep_table_or_path(0, &key_segments[1..], rhs, non_dev_deps);
        }
        "target" if key_segments.len() >= 3 && is_non_dev_dep_table(&key_segments[2]) => {
            record_dep_table_or_path(0, &key_segments[3..], rhs, non_dev_deps);
        }
        _ => {}
    }
}

fn handle_workspace_assignment(
    key_segments: &[String],
    rhs: &str,
    workspace_members: &mut Vec<String>,
    workspace_exclude: &mut Vec<String>,
    workspace_deps: &mut BTreeMap<(usize, String), DepRecord>,
) {
    match key_segments[0].as_str() {
        "members" if key_segments.len() == 1 => {
            if let Some(items) = parse_toml_string_array(rhs) {
                *workspace_members = items;
            }
        }
        "exclude" if key_segments.len() == 1 => {
            if let Some(items) = parse_toml_string_array(rhs) {
                *workspace_exclude = items;
            }
        }
        "dependencies" => {
            record_dep_table_or_path(0, &key_segments[1..], rhs, workspace_deps);
        }
        _ => {}
    }
}

fn is_non_dev_dep_table(segment: &str) -> bool {
    matches!(segment, "dependencies" | "build-dependencies")
}

fn record_dep_table_or_path(
    table_id: usize,
    rest: &[String],
    rhs: &str,
    deps: &mut BTreeMap<(usize, String), DepRecord>,
) {
    if rest.is_empty() {
        record_inline_dep_table(table_id, rhs, deps);
    } else {
        record_dep_assignment(table_id, rest, rhs, deps);
    }
}

fn record_inline_dep_table(
    table_id: usize,
    rhs: &str,
    deps: &mut BTreeMap<(usize, String), DepRecord>,
) {
    let trimmed = rhs.trim();
    if !(trimmed.starts_with('{') && trimmed.ends_with('}')) {
        return;
    }
    let inner = &trimmed[1..trimmed.len() - 1];
    for entry in split_top_level_commas(inner) {
        let Some((lhs, val)) = split_top_level_assignment(entry.trim()) else {
            continue;
        };
        let key = parse_key_path(lhs);
        if !key.is_empty() {
            record_dep_assignment(table_id, &key, val.trim(), deps);
        }
    }
}

fn record_single_dep_field(
    table_id: usize,
    alias: &str,
    key_segments: &[String],
    rhs: &str,
    deps: &mut BTreeMap<(usize, String), DepRecord>,
) {
    if key_segments.len() != 1 {
        return;
    }
    let record = deps.entry((table_id, alias.to_owned())).or_default();
    if key_segments[0] == "package" {
        if let Some(explicit) = parse_toml_string_literal(rhs) {
            record.explicit_package = Some(explicit);
        }
    } else if key_segments[0] == "workspace" && rhs == "true" {
        record.workspace = true;
    }
}

fn record_dep_assignment(
    table_id: usize,
    key_segments: &[String],
    rhs: &str,
    deps: &mut BTreeMap<(usize, String), DepRecord>,
) {
    let Some(alias) = key_segments.first() else {
        return;
    };
    let entry = deps.entry((table_id, alias.clone())).or_default();
    if key_segments.len() == 1 {
        let (explicit, workspace) = extract_inline_dep_fields(rhs);
        if explicit.is_some() {
            entry.explicit_package = explicit;
        }
        if workspace {
            entry.workspace = true;
        }
    } else if key_segments.len() == 2 {
        if key_segments[1] == "package"
            && let Some(explicit) = parse_toml_string_literal(rhs)
        {
            entry.explicit_package = Some(explicit);
        } else if key_segments[1] == "workspace" && rhs == "true" {
            entry.workspace = true;
        }
    }
}

fn finalize_deps(deps: BTreeMap<(usize, String), DepRecord>) -> Vec<DeclaredDep> {
    deps.into_iter()
        .map(|((_, alias), record)| DeclaredDep {
            alias,
            explicit_package: record.explicit_package,
            workspace: record.workspace,
        })
        .collect()
}

fn classify_section(segments: &[String], table_id: usize) -> ManifestSection {
    let refs: Vec<&str> = segments.iter().map(String::as_str).collect();
    match refs.as_slice() {
        ["package"] => ManifestSection::Package,
        ["workspace"] => ManifestSection::Workspace,
        ["workspace", "dependencies"] => ManifestSection::WorkspaceDeps(table_id),
        ["workspace", "dependencies", alias] => ManifestSection::SingleWorkspaceDep {
            table_id,
            alias: (*alias).to_owned(),
        },
        ["dependencies"] | ["build-dependencies"] => ManifestSection::NonDevDeps(table_id),
        ["dependencies", alias] | ["build-dependencies", alias] => {
            ManifestSection::SingleNonDevDep {
                table_id,
                alias: (*alias).to_owned(),
            }
        }
        ["target"] => ManifestSection::TargetTable(table_id),
        ["target", _] => ManifestSection::TargetRoot(table_id),
        ["target", _, "dependencies"] | ["target", _, "build-dependencies"] => {
            ManifestSection::NonDevDeps(table_id)
        }
        ["target", _, "dependencies", alias] | ["target", _, "build-dependencies", alias] => {
            ManifestSection::SingleNonDevDep {
                table_id,
                alias: (*alias).to_owned(),
            }
        }
        _ => ManifestSection::Other,
    }
}

#[derive(Clone, Copy, Eq, PartialEq)]
enum StringState {
    None,
    Basic,
    Literal,
    MultilineBasic,
    MultilineLiteral,
}

fn strip_toml_line_comment(raw_line: &str) -> &str {
    let bytes = raw_line.as_bytes();
    let mut idx = 0;
    let mut state = StringState::None;

    while idx < bytes.len() {
        match state {
            StringState::None => {
                if bytes[idx] == b'#' {
                    return &raw_line[..idx];
                }
                if bytes[idx..].starts_with(b"\"\"\"") {
                    state = StringState::MultilineBasic;
                    idx += 3;
                } else if bytes[idx..].starts_with(b"'''") {
                    state = StringState::MultilineLiteral;
                    idx += 3;
                } else if bytes[idx] == b'"' {
                    state = StringState::Basic;
                    idx += 1;
                } else if bytes[idx] == b'\'' {
                    state = StringState::Literal;
                    idx += 1;
                } else {
                    idx += 1;
                }
            }
            StringState::Basic => {
                if bytes[idx] == b'\\' {
                    idx = (idx + 2).min(bytes.len());
                } else if bytes[idx] == b'"' {
                    state = StringState::None;
                    idx += 1;
                } else {
                    idx += 1;
                }
            }
            StringState::Literal => {
                if bytes[idx] == b'\'' {
                    state = StringState::None;
                }
                idx += 1;
            }
            StringState::MultilineBasic => {
                if bytes[idx] == b'\\' {
                    idx = (idx + 2).min(bytes.len());
                } else if bytes[idx..].starts_with(b"\"\"\"") {
                    state = StringState::None;
                    idx += 3;
                } else {
                    idx += 1;
                }
            }
            StringState::MultilineLiteral => {
                if bytes[idx..].starts_with(b"'''") {
                    state = StringState::None;
                    idx += 3;
                } else {
                    idx += 1;
                }
            }
        }
    }

    raw_line
}

fn collect_toml_statements(content: &str) -> Vec<String> {
    let mut statements = Vec::new();
    let mut current = String::new();
    let mut string_state = StringState::None;
    let mut depth: usize = 0;

    for raw_line in content.lines() {
        let bytes = raw_line.as_bytes();
        let mut idx = 0;
        let mut line_buf = String::new();

        while idx < bytes.len() {
            match string_state {
                StringState::None => {
                    if bytes[idx] == b'#' {
                        break;
                    }
                    if bytes[idx..].starts_with(b"\"\"\"") {
                        string_state = StringState::MultilineBasic;
                        line_buf.push_str("\"\"\"");
                        idx += 3;
                        continue;
                    }
                    if bytes[idx..].starts_with(b"'''") {
                        string_state = StringState::MultilineLiteral;
                        line_buf.push_str("'''");
                        idx += 3;
                        continue;
                    }
                    let Some(ch) = raw_line[idx..].chars().next() else {
                        break;
                    };
                    match ch {
                        '"' => string_state = StringState::Basic,
                        '\'' => string_state = StringState::Literal,
                        '{' | '[' => depth += 1,
                        '}' | ']' => depth = depth.saturating_sub(1),
                        _ => {}
                    }
                    line_buf.push(ch);
                    idx += ch.len_utf8();
                }
                StringState::Basic => {
                    let Some(ch) = raw_line[idx..].chars().next() else {
                        break;
                    };
                    line_buf.push(ch);
                    idx += ch.len_utf8();
                    if ch == '\\'
                        && let Some(escaped) = raw_line[idx..].chars().next()
                    {
                        line_buf.push(escaped);
                        idx += escaped.len_utf8();
                    } else if ch == '"' {
                        string_state = StringState::None;
                    }
                }
                StringState::Literal => {
                    let Some(ch) = raw_line[idx..].chars().next() else {
                        break;
                    };
                    line_buf.push(ch);
                    idx += ch.len_utf8();
                    if ch == '\'' {
                        string_state = StringState::None;
                    }
                }
                StringState::MultilineBasic => {
                    if bytes[idx..].starts_with(b"\"\"\"") {
                        string_state = StringState::None;
                        line_buf.push_str("\"\"\"");
                        idx += 3;
                        continue;
                    }
                    let Some(ch) = raw_line[idx..].chars().next() else {
                        break;
                    };
                    line_buf.push(ch);
                    idx += ch.len_utf8();
                    if ch == '\\'
                        && let Some(escaped) = raw_line[idx..].chars().next()
                    {
                        line_buf.push(escaped);
                        idx += escaped.len_utf8();
                    }
                }
                StringState::MultilineLiteral => {
                    if bytes[idx..].starts_with(b"'''") {
                        string_state = StringState::None;
                        line_buf.push_str("'''");
                        idx += 3;
                        continue;
                    }
                    let Some(ch) = raw_line[idx..].chars().next() else {
                        break;
                    };
                    line_buf.push(ch);
                    idx += ch.len_utf8();
                }
            }
        }

        if !current.is_empty() {
            current.push('\n');
        }
        current.push_str(&line_buf);

        if string_state == StringState::None && depth == 0 {
            let finished = std::mem::take(&mut current);
            if !finished.trim().is_empty() {
                statements.push(finished);
            }
        }
    }

    if !current.trim().is_empty() {
        statements.push(current);
    }

    statements
}

fn parse_table_header(statement: &str) -> Option<Vec<String>> {
    if statement.starts_with("[[") && statement.ends_with("]]") && statement.len() >= 4 {
        return Some(parse_key_path(&statement[2..statement.len() - 2]));
    }
    if statement.starts_with('[') && statement.ends_with(']') && statement.len() >= 2 {
        return Some(parse_key_path(&statement[1..statement.len() - 1]));
    }
    None
}

fn split_top_level_assignment(statement: &str) -> Option<(&str, &str)> {
    let bytes = statement.as_bytes();
    let mut idx = 0;
    let mut state = StringState::None;
    let mut depth: usize = 0;

    while idx < bytes.len() {
        match state {
            StringState::None => {
                if bytes[idx..].starts_with(b"\"\"\"") {
                    state = StringState::MultilineBasic;
                    idx += 3;
                } else if bytes[idx..].starts_with(b"'''") {
                    state = StringState::MultilineLiteral;
                    idx += 3;
                } else {
                    match bytes[idx] {
                        b'"' => state = StringState::Basic,
                        b'\'' => state = StringState::Literal,
                        b'{' | b'[' => depth += 1,
                        b'}' | b']' => depth = depth.saturating_sub(1),
                        b'=' if depth == 0 => {
                            return Some((&statement[..idx], &statement[idx + 1..]));
                        }
                        _ => {}
                    }
                    idx += 1;
                }
            }
            StringState::Basic => {
                if bytes[idx] == b'\\' {
                    idx = (idx + 2).min(bytes.len());
                } else if bytes[idx] == b'"' {
                    state = StringState::None;
                    idx += 1;
                } else {
                    idx += 1;
                }
            }
            StringState::Literal => {
                if bytes[idx] == b'\'' {
                    state = StringState::None;
                }
                idx += 1;
            }
            StringState::MultilineBasic => {
                if bytes[idx] == b'\\' {
                    idx = (idx + 2).min(bytes.len());
                } else if bytes[idx..].starts_with(b"\"\"\"") {
                    state = StringState::None;
                    idx += 3;
                } else {
                    idx += 1;
                }
            }
            StringState::MultilineLiteral => {
                if bytes[idx..].starts_with(b"'''") {
                    state = StringState::None;
                    idx += 3;
                } else {
                    idx += 1;
                }
            }
        }
    }

    None
}

fn parse_key_path(raw: &str) -> Vec<String> {
    let mut segments = Vec::new();
    let mut current = String::new();
    let mut in_basic = false;
    let mut in_literal = false;
    let mut escaped = false;

    for ch in raw.chars() {
        if in_basic {
            if escaped {
                current.push(ch);
                escaped = false;
            } else if ch == '\\' {
                escaped = true;
            } else if ch == '"' {
                in_basic = false;
            } else {
                current.push(ch);
            }
            continue;
        }
        if in_literal {
            if ch == '\'' {
                in_literal = false;
            } else {
                current.push(ch);
            }
            continue;
        }
        match ch {
            '"' => in_basic = true,
            '\'' => in_literal = true,
            '.' => {
                let seg = current.trim();
                if !seg.is_empty() {
                    segments.push(seg.to_owned());
                }
                current.clear();
            }
            _ => current.push(ch),
        }
    }

    let seg = current.trim();
    if !seg.is_empty() {
        segments.push(seg.to_owned());
    }
    segments
}

fn parse_toml_string_literal(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.starts_with("\"\"\"") && trimmed.ends_with("\"\"\"") && trimmed.len() >= 6 {
        let mut inner = &trimmed[3..trimmed.len() - 3];
        if let Some(rest) = inner.strip_prefix("\r\n") {
            inner = rest;
        } else if let Some(rest) = inner.strip_prefix('\n') {
            inner = rest;
        }
        return Some(unescape_basic_toml_string(inner, true));
    }
    if trimmed.starts_with("'''") && trimmed.ends_with("'''") && trimmed.len() >= 6 {
        let mut inner = &trimmed[3..trimmed.len() - 3];
        if let Some(rest) = inner.strip_prefix("\r\n") {
            inner = rest;
        } else if let Some(rest) = inner.strip_prefix('\n') {
            inner = rest;
        }
        return Some(inner.to_owned());
    }
    if trimmed.starts_with('"') && trimmed.ends_with('"') && trimmed.len() >= 2 {
        return Some(unescape_basic_toml_string(
            &trimmed[1..trimmed.len() - 1],
            false,
        ));
    }
    if trimmed.starts_with('\'') && trimmed.ends_with('\'') && trimmed.len() >= 2 {
        return Some(trimmed[1..trimmed.len() - 1].to_owned());
    }
    None
}

fn unescape_basic_toml_string(inner: &str, multiline: bool) -> String {
    let mut out = String::new();
    let mut chars = inner.chars().peekable();
    while let Some(ch) = chars.next() {
        if ch != '\\' {
            out.push(ch);
            continue;
        }
        let Some(next) = chars.next() else {
            break;
        };
        if multiline && matches!(next, ' ' | '\t' | '\r' | '\n') {
            while let Some(&ws) = chars.peek() {
                if matches!(ws, ' ' | '\t' | '\r' | '\n') {
                    chars.next();
                } else {
                    break;
                }
            }
            continue;
        }
        match next {
            'n' => out.push('\n'),
            'r' => out.push('\r'),
            't' => out.push('\t'),
            '\\' => out.push('\\'),
            '"' => out.push('"'),
            other => out.push(other),
        }
    }
    out
}

fn parse_toml_string_array(raw: &str) -> Option<Vec<String>> {
    let trimmed = raw.trim();
    if !(trimmed.starts_with('[') && trimmed.ends_with(']')) {
        return None;
    }
    let inner = &trimmed[1..trimmed.len() - 1];
    let mut values = Vec::new();
    for item in split_top_level_commas(inner) {
        let item = item.trim();
        if item.is_empty() {
            continue;
        }
        if let Some(value) = parse_toml_string_literal(item) {
            values.push(value);
        }
    }
    Some(values)
}

fn extract_inline_dep_fields(rhs: &str) -> (Option<String>, bool) {
    let trimmed = rhs.trim();
    if !(trimmed.starts_with('{') && trimmed.ends_with('}')) {
        return (None, false);
    }
    let inner = &trimmed[1..trimmed.len() - 1];
    let mut explicit_package = None;
    let mut workspace = false;
    for entry in split_top_level_commas(inner) {
        let Some((lhs, val)) = split_top_level_assignment(entry.trim()) else {
            continue;
        };
        let key = parse_key_path(lhs);
        if key.len() == 1 {
            if key[0] == "package" {
                explicit_package = parse_toml_string_literal(val.trim());
            } else if key[0] == "workspace" && val.trim() == "true" {
                workspace = true;
            }
        }
    }
    (explicit_package, workspace)
}

fn split_top_level_commas(input: &str) -> Vec<&str> {
    let bytes = input.as_bytes();
    let mut parts = Vec::new();
    let mut start = 0;
    let mut idx = 0;
    let mut state = StringState::None;
    let mut depth: usize = 0;

    while idx < bytes.len() {
        match state {
            StringState::None => {
                if bytes[idx..].starts_with(b"\"\"\"") {
                    state = StringState::MultilineBasic;
                    idx += 3;
                } else if bytes[idx..].starts_with(b"'''") {
                    state = StringState::MultilineLiteral;
                    idx += 3;
                } else {
                    match bytes[idx] {
                        b'"' => state = StringState::Basic,
                        b'\'' => state = StringState::Literal,
                        b'{' | b'[' => depth += 1,
                        b'}' | b']' => depth = depth.saturating_sub(1),
                        b',' if depth == 0 => {
                            parts.push(&input[start..idx]);
                            start = idx + 1;
                        }
                        _ => {}
                    }
                    idx += 1;
                }
            }
            StringState::Basic => {
                if bytes[idx] == b'\\' {
                    idx = (idx + 2).min(bytes.len());
                } else if bytes[idx] == b'"' {
                    state = StringState::None;
                    idx += 1;
                } else {
                    idx += 1;
                }
            }
            StringState::Literal => {
                if bytes[idx] == b'\'' {
                    state = StringState::None;
                }
                idx += 1;
            }
            StringState::MultilineBasic => {
                if bytes[idx] == b'\\' {
                    idx = (idx + 2).min(bytes.len());
                } else if bytes[idx..].starts_with(b"\"\"\"") {
                    state = StringState::None;
                    idx += 3;
                } else {
                    idx += 1;
                }
            }
            StringState::MultilineLiteral => {
                if bytes[idx..].starts_with(b"'''") {
                    state = StringState::None;
                    idx += 3;
                } else {
                    idx += 1;
                }
            }
        }
    }

    parts.push(&input[start..]);
    parts
}

fn audit_cargo_lock_str(content: &str) -> Result<Vec<String>> {
    let mut crates = BTreeSet::new();
    let mut in_package = false;

    for raw_line in content.lines() {
        let line = strip_toml_line_comment(raw_line).trim();
        if line == "[[package]]" {
            in_package = true;
            continue;
        }
        if line.starts_with('[') {
            in_package = false;
            continue;
        }
        if !in_package {
            continue;
        }
        if let Some((lhs, rhs)) = split_top_level_assignment(line)
            && lhs.trim() == "name"
            && let Some(name) = parse_toml_string_literal(rhs.trim())
        {
            crates.insert(name);
        }
    }

    if crates.is_empty() {
        bail!("Cargo.lock contained no [[package]] entries");
    }

    let mut violations = Vec::new();
    for crate_name in crates {
        if is_denied_telemetry_crate(&crate_name) {
            violations.push(format!(
                "Cargo.lock: denied telemetry/analytics/crash-reporting crate `{crate_name}` is forbidden"
            ));
        }
    }

    Ok(violations)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_workspace(label: &str) -> PathBuf {
        let unique = format!(
            "tungstn-xtask-egress-{label}-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map_or(0, |duration| duration.as_nanos())
        );
        let dir = std::env::temp_dir().join(unique);
        fs::create_dir_all(dir.join("crates")).expect("create temp workspace");
        dir
    }

    fn write_file(path: &Path, content: &str) {
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).expect("create parent dirs");
        }
        fs::write(path, content).expect("write fixture file");
    }

    #[test]
    fn passes_on_real_workspace() {
        let root = crate::workspace_root();
        run(&root).expect("real workspace must pass Rust egress & telemetry audit");
    }

    #[test]
    fn allows_tungstn_core_and_dev_dependencies_only() {
        let root = temp_workspace("allow-core-and-dev");
        write_file(
            &root.join("Cargo.toml"),
            r#"
[workspace]
members = ["crates/*"]

[workspace.dependencies]
reqwest = "0.13"
livekit = "0.13"
matrix-sdk = "0.21"
"#,
        );
        write_file(
            &root.join("crates/tungstn-core/Cargo.toml"),
            r#"
[package]
name = "tungstn-core"

[dependencies]
reqwest.workspace = true
livekit.workspace = true
matrix-sdk.workspace = true
"#,
        );
        write_file(
            &root.join("crates/tungstn-node/Cargo.toml"),
            r#"
[package]
name = "tungstn-node"

[dependencies]
# reqwest = "0.13" (commented out)
tungstn-core = { path = "../tungstn-core", features = ["reqwest"] }
tokio.workspace = true

[dev-dependencies]
matrix-sdk = { workspace = true, features = ["testing"] }

[target.'cfg(unix)'.dev-dependencies]
reqwest = "0.13"
"#,
        );
        write_file(
            &root.join("Cargo.lock"),
            "version = 4\n\n[[package]]\nname = \"unicode-segmentation\"\nversion = \"1.12.0\"\n",
        );

        let result = run(&root);
        let _ = fs::remove_dir_all(&root);
        result.expect("core deps and dev-deps must pass");
    }

    #[test]
    fn rejects_non_core_outbound_network_crates_including_workspace_renames_and_exotic_toml() {
        let root = temp_workspace("reject-non-core");
        write_file(
            &root.join("Cargo.toml"),
            r#"
[workspace]
members = [
    "crates/tungstn-core",
    "crates/tungstn-worker",
    "crates/spoofed-core",
    "crates/nested/**",
    "crates/excluded-crate",
]
exclude = ["crates/excluded-crate"]

[workspace.dependencies]
aliased-http = { package = "reqwest", version = "0.13" }
aliased-ws = { package = """tokio-tungstenite""", version = "0.29" }

[dependencies]
isahc = "1"
"#,
        );
        write_file(
            &root.join("crates/tungstn-core/Cargo.toml"),
            "[package]\nname = \"tungstn-core\"\n",
        );
        write_file(
            &root.join("crates/excluded-crate/Cargo.toml"),
            "[package]\nname = \"excluded-crate\"\n[dependencies]\nreqwest = \"0.13\"\n",
        );
        write_file(
            &root.join("crates/tungstn-worker/Cargo.toml"),
            r#"
dependencies.awc = "3"

[package]
name = "tungstn-worker"

[dependencies]
aliased-http.workspace = true
aliased-ws = { workspace = true }
tokio_tungstenite = "0.29"
my_http = {
  version = "0.13",
  package = """
reqwest""",
}
my_lit = { version = "1", package = '''
attohttpc''' }
my_dns.package = "hickory-resolver"

[dependencies.aliased_livekit]
package = "livekit-net"
version = "0.1"

[build-dependencies]
ureq = "2"

[target.'cfg(target_os = "linux")'.dependencies]
hyper = "1"

[target.'cfg(unix)']
dependencies = { curl = "0.4" }

[target]
'cfg(windows)'.dependencies.hyper-rustls = "0.27"
"#,
        );
        write_file(
            &root.join("crates/nested/deep/sub-crate/Cargo.toml"),
            r#"
[package]
name = "sub-crate"

[dependencies]
trust-dns-resolver = "0.23"
"#,
        );
        write_file(
            &root.join("crates/spoofed-core/Cargo.toml"),
            "[package]\nname = \"tungstn-core\"\n\n[dependencies]\nsurf = \"2\"\n",
        );
        write_file(
            &root.join("Cargo.lock"),
            "version = 4\n\n[[package]]\nname = \"tokio\"\nversion = \"1.0.0\"\n",
        );

        let violations = audit_workspace_manifests(&root).expect("audit should produce list");
        let _ = fs::remove_dir_all(&root);

        assert!(
            violations
                .iter()
                .all(|line| !line.contains("excluded-crate")),
            "excluded workspace member should not be audited: {violations:?}"
        );
        for expected in [
            "isahc",
            "awc",
            "aliased-http",
            "aliased-ws",
            "tokio_tungstenite",
            "reqwest",
            "attohttpc",
            "hickory-resolver",
            "livekit-net",
            "ureq",
            "hyper",
            "curl",
            "hyper-rustls",
            "trust-dns-resolver",
            "surf",
        ] {
            assert!(
                violations.iter().any(|line| line.contains(expected)),
                "expected violation mentioning `{expected}`, got: {violations:?}"
            );
        }
    }

    #[test]
    fn rejects_denied_telemetry_crates_in_cargo_lock_even_with_inline_comments() {
        let bad_lock = r#"
version = 4

[[package]]
name = "unicode-segmentation" # benign

[[package]] # comment after table header
name = "sentry-tracing" # inline comment
version = "0.35.0"

[[package]]
name = "sentry_core"
version = "0.35.0"

[[package]]
name = "opentelemetry-otlp" # exporter
version = "0.26.0"

[[package]]
name = "posthog-rs"
version = "0.3.0"
"#;

        let violations = audit_cargo_lock_str(bad_lock).expect("lock parse should succeed");
        assert!(
            violations
                .iter()
                .all(|v| !v.contains("unicode-segmentation"))
        );
        for expected in [
            "sentry-tracing",
            "sentry_core",
            "opentelemetry-otlp",
            "posthog-rs",
        ] {
            assert!(
                violations.iter().any(|line| line.contains(expected)),
                "expected violation for `{expected}`, got: {violations:?}"
            );
        }

        assert!(audit_cargo_lock_str("version = 4\n").is_err());
    }
}
