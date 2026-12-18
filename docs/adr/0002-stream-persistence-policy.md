# ADR 0002 — Assistant replies are persisted on every terminal stream state

- **Status:** Accepted
- **Date:** 2026-12-19
- **Scope:** `apps/web/src/store/coordination.ts`, conversation streaming lifecycle

## Context

A chat stream ends in one of three states: natural completion, user-initiated
abort, or backend/stream error. During streaming, the assistant reply lives in
the in-memory message store (fed by buffered token flushes); SQLite is the
source of truth that survives a restart. The only backend write of assistant
content was on the completion path, so a reply the user stopped — or one that
died with a stream error — existed only in memory: the partial text stayed
visible for the session and vanished permanently on restart. The persistence
API (`cmd_message_append`) upserts by message id, which makes re-writing the
same message id an idempotent overwrite rather than a duplicate.

## Decision

The stream lifecycle coordinator (`store/coordination.ts`) is the single owner
of terminal-state persistence. For every terminal reason that keeps content
(`complete`, `abort`, `error`), `stopStream` — after flushing buffered tokens
into the message store and applying the terminal marker — persists that
stream's assistant message through the same retrying append wrapper the
completion path uses. The decisions are declared in one transition table
(`STOP_TRANSITIONS`: flush / stopped-marker / persist per reason) so adding a
new stop reason forces all three to be declared together.

Properties of the policy:

- The write targets exactly the assistant message carrying the stream's
  request id — never "the last message" — because the stream is registered
  before the turn's placeholder exists and the user can delete or supersede
  messages mid-stream.
- A later completion overwrites an earlier persisted partial via the
  id-upsert, so event ordering (abort resolving before or after a late
  completion) cannot produce duplicate rows.
- A terminal turn with no content and no error metadata is normalized in
  memory but not persisted: there is nothing the user saw worth restoring,
  and a blank row would resurface as an unexplained empty bubble.
- Destructive flows (conversation delete, clear-all) suppress the terminal
  write: persisting would race the delete, burn retries, and toast a save
  failure for content the user has already discarded.
- Persistence failures after the wrapper's retries surface the same
  translated error toast and log fields the completion path uses.

## Alternatives considered

- **Persist completed replies only; discard partials.** Loses user-visible
  content on stop/error — the exact data-loss mode this policy removes.
- **Discard partials and mark the turn errored.** Same loss; additionally
  misrepresents what the user actually read on screen.
- **Persist from the event adapter (`useTauriEvents`) per terminal event.**
  Splits the lifecycle policy across two modules and re-persists per duplicate
  event; the coordinator already owns flush, marker, and teardown order, so
  persistence belongs at the same choke point.
- **Persist from the send pipeline when the send attempt ends.** A second
  persist site racing the coordinator with different lifetime rules; removed
  in favor of the single writer.

## Consequences

- One writer of assistant content: no terminal state can leave the reply
  unpersisted, and no path can double-write with divergent shapes.
- Upsert-by-id makes duplicate or out-of-order resolutions idempotent; the
  write is fire-and-forget (callers never block on durability), matching how
  completion persistence already behaved.
- Aborted/errored streams now cost one extra append write — bounded, retried
  by the existing wrapper, and skipped for destructive flows.
- The `stopped` flag remains a session-only UI marker: the backend message
  schema does not store it, so after a restart a truncated reply renders as a
  completed message. Documented deliberately; changing it would be a schema
  change, not a policy tweak.

## Migration and rollback considerations

No schema or API change: the policy reuses the existing append upsert and
retry wrapper. Reverting the policy (returning to completion-only
persistence) is a one-table-entry change per reason and loses no data that was
already written.
