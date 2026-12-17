'use client';

import { useEffect } from 'react';
import { abortActiveStream } from '@/store/coordination';

/**
 * Aborts every active chat stream when the host component unmounts (window
 * close / reload / navigation away from the chat view). Without this, the
 * backend task keeps streaming to completion against a dead listener set —
 * it self-cleans eventually, but only after running to the end or hitting
 * the absolute stream timeout.
 *
 * Mounted once in HomeClient; other in-app flows (stop button, delete,
 * clear-all) abort through their own paths and never reach this cleanup
 * because HomeClient stays mounted.
 */
export function useAbortStreamsOnUnmount(): void {
  useEffect(() => {
    return () => {
      abortActiveStream();
    };
  }, []);
}
