//! Encryption delivery and receive-policy characterization tests against the pinned SDK.
//!
//! Exercise real key recipients and decryption, including successful sends
//! which exclude a device. A successful `share_room_key` alone cannot prove
//! delivery. All identities, keys, and plaintext here are synthetic/in-memory.

mod fixture;
mod non_crypto;
mod receive;
mod receive_timeline;
mod send;
