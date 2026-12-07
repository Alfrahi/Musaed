//! Build script for Tauri and TypeScript type generation.

fn main() {
    // Run Tauri build
    tauri_build::build();

    // Re-run build script if any Rust files in src-tauri/src change
    println!("cargo:rerun-if-changed=src");

    // NOTE: TypeScript type generation from the `specta::Type` derives on the
    // payload models (payloads/models.rs, rag/types.rs, conversation/models.rs)
    // is a planned follow-up. Until a real exporter (e.g. specta-typescript) is
    // wired up, no placeholder file is written — the previous placeholder was
    // misleading dead output that nothing consumed.
}
