# ADR 0003 — Two-layer IPC payload validation (browser structural checks, authoritative Rust validation)

- **Status:** Accepted
- **Date:** 2026-12-19
- **Scope:** `apps/web/src/lib/ipc/transport.ts`, `src-tauri/src/validation.rs`, `src-tauri/src/generated_validation.rs`, `packages/contracts`

## Context

IPC payloads were checked at seven to eight layers on some paths: transport
zod schemas validated requests _and_ re-validated response data payloads,
feature code re-validated arguments, the contract validator cross-checked
signatures, and Rust re-validated every command input from generated limits.
Response re-validation duplicated the backend's authoritative serde +
validation work on every call, added maintenance surface (two schema copies
that could drift), and delayed rejection of malformed responses by a full
round trip the frontend cannot recover from anyway. The backend already owned
validation that must be authoritative: it guards the trust boundary for
filesystem paths, SQL, and the model service, and it runs from generated
constants shared with TypeScript via codegen.

## Decision

Payload validation is split into exactly two layers:

1. **Cheap structural checks in the browser** (`transport.ts`): request
   arguments pass per-command structural zod checks (shape, presence, length
   bounds); responses pass an envelope-shape check (`{success, data, error}`)
   only — the `data` payload is trusted from serde and the Rust command
   structs. Security gates stay here regardless: the Ollama URL allowlist,
   the Tauri-presence guard, per-call timeout, and latency budgets. Locally
   blocked calls keep their existing toast behavior.
2. **Authoritative validation in Rust** for every command, driven by the
   generated limit constants (`generated_validation.rs`) and generated
   defaults (`generated_defaults.rs`) produced from the shared TypeScript
   constants, plus serde deserialization of the typed request structs.

`packages/contracts` remains the schema/type source of truth and feeds the
codegen + fixture checks; it is no longer duplicated into a second
full-payload validation pass at the transport boundary.

## Alternatives considered

- **Full zod validation in both directions.** Rejected: every response pays a
  parse-and-validate cost to re-derive what serde just proved, and each
  schema copy is a drift hazard. Local rejections earlier than the round trip
  only matter for requests, which layer 1 still covers.
- **No frontend checks (Rust only).** Rejected: obviously malformed requests
  would round-trip to the backend for rejection, wasting IPC latency on
  garbage and losing the fast local-block UX; the structural tier also keeps
  non-Tauri/dev accidents from producing confusing backend errors.
- **Generated zod schemas from Rust types (specta-style exporter).**
  Rejected for now — see ADR 0005; the fixture round-trip plus the strict
  signature validator cover wire-shape drift without a new generator
  pipeline.

## Consequences

- Slightly later feedback for unusual malformed payloads (rejection moves to
  the Rust round trip). Accepted: the structural tier still catches shape and
  bound violations locally, and Rust rejections carry precise error codes.
- One authoritative place per rule: bounds live once in shared constants,
  compile into Rust via codegen, and are enforced with `--check` gates in CI,
  so hand-triplicated defaults drift is machine-detected.
- Less validation code on hot paths and fewer schema copies to keep in sync.
- The envelope-shape check intentionally does not protect against a backend
  that returns wrong-domain data inside a valid envelope — that class is
  covered by the typed Rust command surface and the serde fixtures, not by
  runtime frontend re-validation.

## Migration and rollback considerations

Layer changes are code-only (no persisted data or wire format change).
Reintroducing response payload validation for a specific command is additive:
add an entry to the transport's per-command return-schema map without touching
the backend.
