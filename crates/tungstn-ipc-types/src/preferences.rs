use serde::{Deserialize, Serialize};

/// A preference value that can be stored and serialized across FFI.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, schemars::JsonSchema)]
#[serde(untagged)]
pub enum PreferenceValue {
    Bool(bool),
    String(String),
    Float(f64),
    Int(i64),
    Null,
}

#[cfg(test)]
mod tests {
    use super::PreferenceValue;
    use serde_json::json;

    #[test]
    fn preference_value_serializes_every_variant_without_tags() {
        for (value, expected) in [
            (PreferenceValue::Bool(true), "true"),
            (PreferenceValue::String("value".to_owned()), r#""value""#),
            (PreferenceValue::Float(1.5), "1.5"),
            (PreferenceValue::Float(42.0), "42.0"),
            (PreferenceValue::Int(42), "42"),
            (PreferenceValue::Null, "null"),
        ] {
            assert_eq!(
                serde_json::to_string(&value).expect("serialize preference value"),
                expected
            );
        }
    }

    #[test]
    fn preference_value_deserializes_untagged_scalars_in_variant_order() {
        for (wire, expected) in [
            (json!(false), PreferenceValue::Bool(false)),
            (json!("value"), PreferenceValue::String("value".to_owned())),
            (json!(1.5), PreferenceValue::Float(1.5)),
            (json!(null), PreferenceValue::Null),
        ] {
            assert_eq!(
                serde_json::from_value::<PreferenceValue>(wire)
                    .expect("deserialize preference value"),
                expected
            );
        }
    }

    #[test]
    fn integral_json_preserves_the_legacy_int_to_float_asymmetry() {
        let wire = serde_json::to_value(PreferenceValue::Int(42))
            .expect("serialize integral preference value");
        assert_eq!(wire, json!(42));
        assert_eq!(
            serde_json::from_value::<PreferenceValue>(wire)
                .expect("deserialize integral preference value"),
            PreferenceValue::Float(42.0)
        );
    }

    #[test]
    fn preference_value_rejects_structured_json() {
        for wire in [json!([]), json!({ "nested": true })] {
            let error = serde_json::from_value::<PreferenceValue>(wire)
                .expect_err("structured values must remain unsupported");
            assert!(error.is_data());
        }
    }
}
