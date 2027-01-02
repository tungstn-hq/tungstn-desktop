use std::collections::{BTreeMap, BTreeSet};

use schemars::JsonSchema;
use serde_json::{Map, Value};

const CUSTOM_BRIDGE_COMMAND_IDS: &[&str] = &[
    "change_password",
    "get_room_notification_mode",
    "set_room_notification_mode",
    "get_global_shortcuts_status",
    "configure_global_shortcuts",
    "reset_global_shortcuts",
    "reload_global_shortcuts",
    "record_native_shortcut",
    "record_global_mouse_shortcut",
    "fetch_media",
    "fetch_media_thumbnail",
    "fetch_media_source",
];

pub(crate) struct ContractCatalog {
    schemas: BTreeMap<String, Value>,
}

impl Default for ContractCatalog {
    fn default() -> Self {
        let mut catalog = Self {
            schemas: BTreeMap::new(),
        };
        catalog.insert_schema(
            "JsonValue".to_owned(),
            serde_json::json!({
                "anyOf": [
                    { "type": "null" },
                    { "type": "boolean" },
                    { "type": "number" },
                    { "type": "string" },
                    {
                        "type": "array",
                        "items": { "$ref": "#/$defs/JsonValue" }
                    },
                    {
                        "type": "object",
                        "additionalProperties": { "$ref": "#/$defs/JsonValue" }
                    }
                ]
            }),
        );
        catalog
    }
}

impl ContractCatalog {
    pub(crate) fn register<T: JsonSchema>(&mut self) -> &mut Self {
        let mut root =
            serde_json::to_value(schemars::schema_for!(T)).expect("serialize contract schema");
        let root = root
            .as_object_mut()
            .expect("Schemars must produce an object schema");

        if let Some(Value::Object(definitions)) = root.remove("$defs") {
            for (name, schema) in definitions {
                self.insert_schema(name, schema);
            }
        }

        root.remove("$schema");
        root.remove("title");
        self.insert_schema(T::schema_name().into_owned(), Value::Object(root.clone()));
        self
    }

    pub(crate) fn typescript(&self) -> String {
        self.assert_references_resolve();
        let mut output = String::new();

        for (index, (name, schema)) in self.schemas.iter().enumerate() {
            if index > 0 {
                output.push_str("\n\n");
            }
            if let Some(description) = schema.get("description").and_then(Value::as_str) {
                output.push_str(&typescript_doc(description, ""));
                output.push('\n');
            }
            output.push_str("export type ");
            output.push_str(name);
            output.push_str(" = ");
            output.push_str(&render_schema(schema, SchemaContext::Root));
        }

        output
    }

    fn insert_schema(&mut self, name: String, schema: Value) {
        match self.schemas.get(&name) {
            Some(existing) => assert_eq!(
                existing, &schema,
                "contract schema {name} was generated inconsistently"
            ),
            None => {
                self.schemas.insert(name, schema);
            }
        }
    }

    fn assert_references_resolve(&self) {
        let mut references = BTreeSet::new();
        for schema in self.schemas.values() {
            collect_references(schema, &mut references);
        }

        for reference in references {
            assert!(
                self.schemas.contains_key(reference),
                "contract schema references missing definition {reference}"
            );
        }
    }
}

#[derive(Clone, Copy)]
enum SchemaContext {
    Root,
    Nested,
}

fn collect_references<'a>(schema: &'a Value, references: &mut BTreeSet<&'a str>) {
    match schema {
        Value::Array(values) => {
            for value in values {
                collect_references(value, references);
            }
        }
        Value::Object(values) => {
            if let Some(reference) = values.get("$ref").and_then(Value::as_str) {
                references.insert(
                    reference
                        .rsplit('/')
                        .next()
                        .expect("schema reference must have a terminal name"),
                );
            }
            for value in values.values() {
                collect_references(value, references);
            }
        }
        Value::Null | Value::Bool(_) | Value::Number(_) | Value::String(_) => {}
    }
}

fn render_schema(schema: &Value, context: SchemaContext) -> String {
    let Some(schema) = schema.as_object() else {
        return render_literal(schema);
    };

    if let Some(reference) = schema.get("$ref").and_then(Value::as_str) {
        return reference
            .rsplit('/')
            .next()
            .expect("schema reference must have a terminal name")
            .to_owned();
    }
    if let Some(value) = schema.get("const") {
        return render_literal(value);
    }
    if let Some(values) = schema.get("enum").and_then(Value::as_array) {
        return join_unique(values.iter().map(render_literal));
    }
    if let Some(variants) = schema
        .get("oneOf")
        .or_else(|| schema.get("anyOf"))
        .and_then(Value::as_array)
    {
        return render_union(variants, context);
    }

    match schema.get("type") {
        Some(Value::String(kind)) => render_kind(kind, schema),
        Some(Value::Array(kinds)) => join_unique(kinds.iter().map(|kind| {
            render_kind(
                kind.as_str()
                    .expect("schema type arrays may only contain strings"),
                schema,
            )
        })),
        None if schema.contains_key("properties")
            || schema.contains_key("additionalProperties") =>
        {
            render_object(schema)
        }
        None => "JsonValue".to_owned(),
        Some(other) => panic!("unsupported schema type: {other}"),
    }
}

fn render_union(variants: &[Value], context: SchemaContext) -> String {
    let rendered = variants
        .iter()
        .map(|variant| {
            (
                variant.get("description").and_then(Value::as_str),
                render_schema(variant, SchemaContext::Nested),
            )
        })
        .collect::<Vec<_>>();

    if rendered
        .iter()
        .any(|(description, _)| description.is_some())
        && matches!(context, SchemaContext::Root)
    {
        return rendered
            .into_iter()
            .map(|(description, type_name)| match description {
                Some(description) => {
                    format!("\n{}\n{type_name}", typescript_doc(description, ""))
                }
                None => format!("\n{type_name}"),
            })
            .collect::<Vec<_>>()
            .join(" |");
    }

    join_unique(rendered.into_iter().map(|(_, type_name)| type_name))
}

fn render_kind(kind: &str, schema: &Map<String, Value>) -> String {
    match kind {
        "boolean" => "boolean".to_owned(),
        "integer" | "number" => "number".to_owned(),
        "null" => "null".to_owned(),
        "string" => "string".to_owned(),
        "array" => {
            let item = schema
                .get("items")
                .map(|items| render_schema(items, SchemaContext::Nested))
                .unwrap_or_else(|| "JsonValue".to_owned());
            if item.contains(" | ") {
                format!("({item})[]")
            } else {
                format!("{item}[]")
            }
        }
        "object" => render_object(schema),
        other => panic!("unsupported JSON Schema type {other}"),
    }
}

fn render_object(schema: &Map<String, Value>) -> String {
    let Some(properties) = schema.get("properties").and_then(Value::as_object) else {
        return match schema.get("additionalProperties") {
            Some(Value::Bool(true)) | None => "Partial<{ [key in string]: JsonValue }>".to_owned(),
            Some(Value::Bool(false)) => "Record<string, never>".to_owned(),
            Some(additional) => format!(
                "Partial<{{ [key in string]: {} }}>",
                render_schema(additional, SchemaContext::Nested)
            ),
        };
    };

    let multiline = properties.values().any(|property| {
        property
            .get("description")
            .and_then(Value::as_str)
            .is_some()
    });

    if !multiline {
        let fields = properties
            .iter()
            .map(|(name, property)| render_property(name, property, false))
            .collect::<Vec<_>>()
            .join("; ");
        return if fields.is_empty() {
            "{ }".to_owned()
        } else {
            format!("{{ {fields} }}")
        };
    }

    let fields = properties
        .iter()
        .map(|(name, property)| render_property(name, property, true))
        .collect::<Vec<_>>()
        .join("\n");
    format!("{{\n{fields}\n}}")
}

fn render_property(name: &str, schema: &Value, multiline: bool) -> String {
    let optional = schema.get("default").is_some();
    let declaration = format!(
        "{name}{}: {}{}",
        if optional { "?" } else { "" },
        render_schema(schema, SchemaContext::Nested),
        if multiline { ";" } else { "" }
    );

    match schema.get("description").and_then(Value::as_str) {
        Some(description) => format!("{}\n{declaration}", typescript_doc(description, "")),
        None => declaration,
    }
}

fn render_literal(value: &Value) -> String {
    serde_json::to_string(value).expect("serialize schema literal")
}

fn join_unique(values: impl IntoIterator<Item = String>) -> String {
    let mut seen = BTreeSet::new();
    values
        .into_iter()
        .filter(|value| seen.insert(value.clone()))
        .collect::<Vec<_>>()
        .join(" | ")
}

fn typescript_doc(description: &str, indent: &str) -> String {
    let mut output = format!("{indent}/**\n");
    for line in description.lines() {
        if line.is_empty() {
            output.push_str(&format!("{indent} *\n"));
        } else {
            output.push_str(&format!("{indent} * {line}\n"));
        }
    }
    output.push_str(&format!("{indent} */"));
    output
}

fn command_ids_typescript(command_ids: &[&str]) -> String {
    let command_ids = command_ids
        .iter()
        .map(|id| format!("  \"{id}\","))
        .collect::<Vec<_>>()
        .join("\n");

    format!(
        "\
// This file was generated by tungstn-node's export_bindings test. Do not edit manually.
// Regenerate with: cargo test -p tungstn-node export_bindings

export const CORE_COMMAND_IDS = [
{command_ids}
] as const;

export type CoreCommandId = (typeof CORE_COMMAND_IDS)[number];
"
    )
}

pub(crate) fn assert_current(bindings: &str, command_template: &str, command_ids: &[&str]) {
    assert_eq!(
        bindings,
        include_str!("../../../desktop/src/generated/bindings.ts")
    );
    assert_eq!(
        command_ids_typescript(command_ids),
        include_str!("../../../desktop/electron/core-command-ids.ts")
    );

    let generated_wrappers = command_template
        .lines()
        .filter_map(|line| line.split_once("await invoke(\"").map(|(_, rest)| rest))
        .filter_map(|rest| rest.split_once('"').map(|(id, _)| id))
        .collect::<BTreeSet<_>>();
    let custom_bridges = CUSTOM_BRIDGE_COMMAND_IDS
        .iter()
        .copied()
        .collect::<BTreeSet<_>>();
    let public_ids = command_ids.iter().copied().collect::<BTreeSet<_>>();

    assert_eq!(generated_wrappers.len(), 285);
    assert_eq!(custom_bridges.len(), 12);
    assert!(generated_wrappers.is_disjoint(&custom_bridges));
    assert_eq!(
        generated_wrappers
            .union(&custom_bridges)
            .copied()
            .collect::<BTreeSet<_>>(),
        public_ids
    );
}

pub(crate) fn write(bindings: &str, command_ids: &[&str]) {
    std::fs::write("../../desktop/src/generated/bindings.ts", bindings)
        .expect("Failed to write bindings.ts");
    std::fs::write(
        "../../desktop/electron/core-command-ids.ts",
        command_ids_typescript(command_ids),
    )
    .expect("Failed to write core-command-ids.ts");
}
