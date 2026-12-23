use crate::error::{CoreError, Result};

pub(super) fn redirect(raw: &str) -> Result<url::Url> {
    let url = url::Url::parse(raw).map_err(|_| invalid())?;
    if url.scheme() != "http"
        || url.host_str() != Some("127.0.0.1")
        || !url.port().is_some_and(|port| port != 0)
        || url.path() != "/oauth/callback"
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return Err(invalid());
    }
    Ok(url)
}

pub(super) fn validate(
    raw: &str,
    redirect: &url::Url,
    state: &str,
    issuer: &str,
) -> Result<url::Url> {
    let url = url::Url::parse(raw).map_err(|_| invalid())?;
    let mut base = url.clone();
    base.set_query(None);
    if &base != redirect {
        return Err(invalid());
    }
    let mut fields = std::collections::HashMap::new();
    for (key, value) in url.query_pairs() {
        if fields.insert(key, value).is_some() {
            return Err(invalid());
        }
    }
    let field = |key: &str| fields.get(key).map(|value| value.as_ref());
    if field("state") != Some(state)
        || state.is_empty()
        || field("iss") != Some(issuer)
        || (field("code").is_some() == field("error").is_some())
        || field("code").is_some_and(str::is_empty)
        || field("error").is_some_and(str::is_empty)
        || (field("code").is_some()
            && (fields.contains_key("error_description") || fields.contains_key("error_uri")))
    {
        return Err(invalid());
    }
    // SDK 0.20 checks state and PKCE but discards iss. Require RFC 9207's
    // exact issuer match for success AND error responses before calling it.
    Ok(url)
}

fn invalid() -> CoreError {
    CoreError::msg(
        "The browser response could not be verified for this provider. Please try another sign-in method or retry.",
    )
}
