//! TLS provider and client settings shared by the otterd crates.
//!
//! reqwest's own `rustls` feature verifies against the operating system's
//! trust store with the aws-lc provider. A node uses the bundled Mozilla roots
//! and ring instead, so what it trusts never depends on the host image.

use rustls::crypto::CryptoProvider;
use std::sync::Arc;

/// The ring provider every otterd TLS endpoint uses.
#[expect(
    deprecated,
    reason = "rustls steers new code to aws-lc-rs for post-quantum key exchange; \
              switching changes the handshake and adds a C toolchain to the build"
)]
#[must_use]
pub fn provider() -> CryptoProvider {
    rustls::crypto::ring::default_provider()
}

/// TLS 1.2 and 1.3 trusting the bundled Mozilla roots, for HTTP/1.1 clients.
pub fn https_client_config() -> Result<rustls::ClientConfig, rustls::Error> {
    let roots = rustls::RootCertStore {
        roots: webpki_roots::TLS_SERVER_ROOTS.to_vec(),
    };
    let mut config = rustls::ClientConfig::builder_with_provider(Arc::new(provider()))
        .with_safe_default_protocol_versions()?
        .with_root_certificates(roots)
        .with_no_client_auth();
    // reqwest does not set ALPN on a preconfigured backend.
    config.alpn_protocols = vec![b"http/1.1".to_vec()];
    Ok(config)
}
