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
- The policy can only persist what the coordinator observes, so the stream
  loop guarantees every exit path reaches the coordinator as a terminal
  state. A transport read failure, or a clean stream close arriving before
  the `done` completion marker, emits exactly one terminal `ollama-error`
  event (`NETWORK_ERROR` code, request id attached) — `stopStream` then
  flushes and persists the partial instead of the UI waiting on its
  inactivity watchdog with no resolution. Normal completion and
  cancellation stay silent, and once the `done` marker is seen the
  transport-failure and early-EOF paths stay silent too, so those paths can
  never produce a second terminal outcome after completion; the idle
  timeout keeps its pre-existing single-emission behavior, and a late
  timeout after completion is absorbed by the frontend's resolution guard.

## Quit-time behavior and durability ceiling

The policy above covers every terminal state the stream lifecycle observes
while the app is running. Quitting the application is not one of those
states: the in-flight partial reply lives in the webview's in-memory stores,
terminal-state persistence runs in the frontend coordinator, and process exit
does not run the frontend teardown hooks (the unmount-time stream abort
relies on React effect cleanup, which a process exit does not reach).
Quitting the app — the tray menu's Quit item, or the native application
menu's quit entry — while a stream is active therefore discards that stream's
in-flight partial reply. Content already persisted (completed turns, partials
persisted at an earlier stop or error) survives, and the close-to-tray path —
the default window-close behavior — is unaffected because it never exits the
process.

Preserving partials across quit was evaluated as a three-way decision:

- **Signal the webview on the exit request and let it tear down.** Rust would
  emit a lifecycle event from `RunEvent::ExitRequested` and a frontend
  listener registered at app start would run the same idempotent teardown the
  stop button uses. Rejected: the flush window is structurally zero, not
  merely short. An exit request reaches the event loop, which delivers the
  exit-requested event to the run callback while the windows are still intact
  and, unless that callback vetoes it, sets a sticky exit flag in the same
  event-loop turn. Reaching the webview requires evaluating JavaScript inside
  it, which is asynchronous and needs subsequent event-loop iterations that
  never run once the exit flag is set — the evaluation is at best queued and
  the listener never executes. The teardown is also only the first hop of a
  fire-and-forget chain (webview invoke → IPC → write batcher → SQLite
  commit) spanning further iterations, so even a delivered signal could not
  promise durability within the exit turn. Shipping the signal would
  advertise persistence that does not happen.
- **Veto the exit and hold it for a bounded flush window.** Tauri 2 honors an
  exit-request veto for a programmatic exit, so the app could emit the
  signal, hold exit for a bounded window while the webview flushes, and exit
  unconditionally afterwards. The append write is fast enough to fit such a
  window: idle appends flush immediately (channel → blocking task → one
  transaction). Viable, but not selected for this iteration — it introduces a
  deferred-exit mechanism with its own failure modes (added quit latency
  whenever tasks are active, an unresponsive webview, re-entrancy around the
  event loop) to protect content that is bounded to the partials of the
  streams active at the moment of quit, while completed turns are already on
  disk.
- **Document the limitation.** Selected: the quit path deliberately discards
  in-flight partials, and this ADR states that openly instead of shipping a
  mechanism whose flush cannot be delivered.

Durability ceiling, stated honestly: partial-reply persistence is guaranteed
only for terminal states the running app observes (`complete`, `abort`,
`error`). On the quit path nothing flushes at all, and under forced
termination — a crash, OS logout, power loss, or a process kill — no exit
event fires either. Even the veto-and-hold variant above would remain
best-effort: it cannot rescue an unresponsive webview, and its bounded window
carries no durability acknowledgment. If quit-time preservation is ever
required, the veto-and-hold variant is the mechanism to build; a signal-only
variant is insufficient by construction. Closing the window to the tray (the
default) remains the supported way to keep a stream running while stepping
away.

## Migration and rollback considerations

No schema or API change: the policy reuses the existing append upsert and
retry wrapper. Reverting the policy (returning to completion-only
persistence) is a one-table-entry change per reason and loses no data that was
already written.
