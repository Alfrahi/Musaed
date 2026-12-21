'use client';

import type { ReactNode } from 'react';
import ErrorBoundary from './ErrorBoundary';
import { ErrorFallback } from './ErrorFallback';

/**
 * How the containment fallback presents itself:
 * - 'fill'    — the fallback claims the guarded region's flexible space
 *               (flex-1 min-w-0; full cross-axis via stretch). In a row slot
 *               like the sidebar it shares the window with the neighboring
 *               column instead of crowding it out; in a column slot like the
 *               chat area it fills the space above the input.
 * - 'overlay' — the fallback renders as a centered overlay above the app, for
 *               modal surfaces whose own backdrop never mounted.
 */
type FallbackPresentation = 'fill' | 'overlay';

interface FeatureErrorBoundaryProps {
  children: ReactNode;
  /** Forwarded to the underlying boundary — see ErrorBoundary.resetKeys. */
  resetKeys?: unknown[];
  presentation?: FallbackPresentation;
}

/**
 * Contains a render failure to the feature subtree it wraps: the rest of the
 * app keeps running, and the fallback's retry clears the boundary in place —
 * no page reload, so in-memory UI state outside the failed subtree (open
 * conversation caches, in-flight stream registration) survives. The fallback
 * reuses the shared localized error visuals and never surfaces raw error
 * details.
 */
export const FeatureErrorBoundary = ({
  children,
  resetKeys,
  presentation = 'fill',
}: FeatureErrorBoundaryProps) => (
  <ErrorBoundary
    resetKeys={resetKeys}
    fallback={({ reset }) =>
      presentation === 'overlay' ? (
        // Same backdrop idiom as the app's modal layout so a failed modal
        // still reads as a dialog; the panel offers an in-place retry, and
        // closing the modal unmounts the boundary so reopening starts fresh.
        <div className="bg-background/80 fixed inset-0 z-50 flex items-center justify-center p-6 backdrop-blur-sm">
          <div className="border-sidebar-border shadow-pro bg-background w-full max-w-md rounded-lg border">
            <ErrorFallback onRetry={reset} />
          </div>
        </div>
      ) : (
        // flex-1 (not a fixed width) so the fallback shares its row/column
        // with sibling regions instead of squeezing them out; min-w-0 keeps
        // long copy from blowing the slot out past its share.
        <ErrorFallback onRetry={reset} className="min-w-0 flex-1" />
      )
    }
  >
    {children}
  </ErrorBoundary>
);

export default FeatureErrorBoundary;
