import { callInternal } from './transport';
import type { CommandMap } from '@musaed/contracts';

/**
 * Structured Tracing API — append-only trace emission.
 *
 * Trace entries are fire-and-forget: each `append` writes one structured
 * JSON entry into the backend's rotating log stream. There is no span
 * lifecycle state on the backend; correlation is achieved purely through
 * the `traceId` carried on each entry.
 */
export const traceApi = {
  /**
   * Appends a complete trace entry to the persistent log stream.
   * @param input - Structured trace entry with all required fields
   */
  append: (input: CommandMap['cmd_trace_append']['args']['input']) =>
    callInternal('cmd_trace_append', { input }),
};
