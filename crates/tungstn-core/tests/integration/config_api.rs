use tungstn_core::config::PreferenceValue as CorePreferenceValue;
use tungstn_ipc_types::PreferenceValue as IpcPreferenceValue;

#[test]
fn preference_value_remains_identical_at_the_core_compatibility_path() {
    let canonical: IpcPreferenceValue = CorePreferenceValue::String("value".to_owned());
    let compatibility: CorePreferenceValue = canonical;
    assert_eq!(
        compatibility,
        CorePreferenceValue::String("value".to_owned())
    );
}
