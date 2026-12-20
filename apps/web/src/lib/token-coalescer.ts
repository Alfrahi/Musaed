'use client';

// ── rAF token coalescer ─────────────────────────────────────────────────────
// Tokens arrive at ~30-80/sec from Ollama. Without coalescing each one
// triggers a store mutation + React re-render. We buffer tokens in
// per-(conversation, request id) accumulators and flush via a caller-provided
// bulk flush callback inside a single `requestAnimationFrame`, capping
// mutations at ~60/sec (vsync).
//
// Batches are partitioned by request id, not just by conversation: the
// streaming store drops any bulk append whose request id no longer owns the
// conversation's stream. If batches were shared across stream transitions,
// tokens buffered for a torn-down stream would merge with the tokens of the
// stream that replaced it inside the same rAF window, and the store's gate
// would drop the whole batch — silently discarding the new stream's tokens.
// With per-stream batches, a stale stream's tokens flush under their own id
// and are dropped by the gate while the new stream's tokens land under
// theirs.
//
// `drainPendingTokenBatch()` flushes synchronously —
// called by `flushAndStop`/`stopStream` (coordination.ts) before they read
// the streaming buffer so late-arriving tokens accumulated since the last
// rAF tick are written into the store and included in the flush.

/**
 * Pending batches per conversation, keyed by the request id of the stream
 * that produced the tokens. One entry per (conversation, stream) pair.
 */
const pendingBatches: Map<string, Map<string, string>> = new Map();
let rafId: number | null = null;

let bulkFlushFn: ((convId: string, text: string, requestId: string) => void) | null = null;

function flushPendingBatches(): void {
  rafId = null;
  if (pendingBatches.size === 0) return;
  if (!bulkFlushFn) {
    pendingBatches.clear();
    return;
  }
  for (const [convId, batches] of pendingBatches) {
    for (const [requestId, text] of batches) {
      bulkFlushFn(convId, text, requestId);
    }
  }
  pendingBatches.clear();
}

function scheduleFlush(): void {
  if (rafId !== null) return;
  rafId =
    typeof requestAnimationFrame === 'function' ? requestAnimationFrame(flushPendingBatches) : null;
  if (rafId === null) flushPendingBatches();
}

/**
 * Registers the bulk flush function. Called once during app initialization
 * (before any tokens arrive) so the coalescer can push accumulated text
 * into the streaming store without importing the store directly.
 */
export function setBulkFlush(fn: (convId: string, text: string, requestId: string) => void): void {
  bulkFlushFn = fn;
}

/**
 * Buffers a token for the given conversation. Tokens accumulate per
 * (conversation, request id) and are flushed via the bulk flush callback at
 * the next rAF tick — one batch per stream, so a stream transition inside a
 * rAF window never merges tokens across request ids.
 */
export function bufferToken(convId: string, token: string, requestId: string): void {
  let batches = pendingBatches.get(convId);
  if (!batches) {
    batches = new Map();
    pendingBatches.set(convId, batches);
  }
  const existing = batches.get(requestId) ?? '';
  batches.set(requestId, existing + token);
  scheduleFlush();
}

/**
 * Drains any tokens still buffered in the rAF coalescer synchronously.
 * Called by `flushAndStop`/`stopStream` before they read the streaming
 * buffer so no buffered text is lost.
 */
export function drainPendingTokenBatch(): void {
  if (rafId !== null && typeof cancelAnimationFrame === 'function') {
    cancelAnimationFrame(rafId);
  }
  rafId = null;
  flushPendingBatches();
}
