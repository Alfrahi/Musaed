/**
 * Registry of currently-open modal layers, in open order.
 *
 * Escape-key arbitration contract: exactly one layer consumes each Escape
 * keypress. The topmost open modal layer closes itself and stops the event
 * from propagating, so lower layers — other stacked modals and the global
 * stream-stop handler in `useGlobalShortcuts` — never observe the same
 * keypress. `ModalLayout` registers each open instance here on mount and
 * removes it on close, which gives stacked modals a canonical "who is
 * topmost" answer independent of document listener registration order, and
 * gives the global handler a way to recognize an open modal layer (including
 * local-state modals the ui-store cannot see) even for a keypress that never
 * passed through a modal's own document listener.
 */

/** Opaque handle identifying one open modal-layer registration. */
export interface ModalLayerToken {
  readonly id: number;
}

const layers: ModalLayerToken[] = [];
let nextLayerId = 0;

/** Register an open modal layer; returns the token used to unregister it. */
export function pushModalLayer(): ModalLayerToken {
  const token: ModalLayerToken = { id: ++nextLayerId };
  layers.push(token);
  return token;
}

/** Unregister a modal layer by token identity (robust to out-of-order closes). */
export function popModalLayer(token: ModalLayerToken): void {
  const index = layers.indexOf(token);
  if (index !== -1) layers.splice(index, 1);
}

/** True when `token` is the most recently opened still-open modal layer. */
export function isTopmostModalLayer(token: ModalLayerToken | null): boolean {
  return token !== null && layers.length > 0 && layers[layers.length - 1] === token;
}

/** True while any modal layer is open. */
export function hasOpenModalLayers(): boolean {
  return layers.length > 0;
}
