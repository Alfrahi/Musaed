//! Build script for Tauri and TypeScript type generation.

fn main() {
    // Run Tauri build
    tauri_build::build();

    // Re-run build script if any Rust files in src-tauri/src change
    println!("cargo:rerun-if-changed=src");

    // There is deliberately no TypeScript type-export step here. Rust↔TypeScript
    // contract sync is enforced instead by `scripts/validate-contracts.mjs`
    // (command signature cross-check) and the checked-in serde round-trip
    // fixtures (`tests/serde_fixtures.rs` + the matching contracts test).
}
