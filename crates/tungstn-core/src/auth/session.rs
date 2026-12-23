mod credentials;
pub(super) mod persistence;
#[cfg(test)]
mod persistent_construction_tests;
mod refresh;
mod retirement;
pub(crate) mod store;
mod store_recovery;
mod sync_bootstrap;
mod teardown;

use std::path::Path;

use crate::error::Result;
pub(super) use credentials::StoredSession;

pub(super) async fn reset_local_client_store_async(data_dir: &Path) -> Result<()> {
    store::remove_store_dir_async(data_dir).await?;
    tokio::fs::create_dir_all(data_dir).await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use matrix_sdk::{
        encryption::CryptoStoreError,
        ruma::{OwnedDeviceId, UserId},
    };

    use crate::error::CoreError;

    #[test]
    fn crypto_store_mismatch_detection_recognizes_the_sdk_variant() {
        let error = CryptoStoreError::MismatchedAccount {
            expected: (
                UserId::parse("@expected:example.org").expect("expected user ID"),
                OwnedDeviceId::from("EXPECTED"),
            ),
            got: (
                UserId::parse("@actual:example.org").expect("actual user ID"),
                OwnedDeviceId::from("ACTUAL"),
            ),
        };

        let error = CoreError::from(error);

        assert!(error.is_crypto_store_mismatch());
        assert_eq!(
            error.to_string(),
            "the account in the store doesn't match the account in the constructor: expected \
             @expected:example.org:EXPECTED, got @actual:example.org:ACTUAL"
        );
        assert!(!CoreError::from(CryptoStoreError::AccountUnset).is_crypto_store_mismatch());
        assert!(
            std::error::Error::source(&error).is_some(),
            "the SDK mismatch remains available as the causal error"
        );
    }
}
