'use client';

import React, { useEffect, useRef, useState, useCallback, useMemo } from 'react';
import mermaid from 'mermaid';

import {
  detectUnsupportedDiagram,
  preprocessMermaidContent,
  sanitizeMermaidSvg,
} from '@/features/conversation/utils/mermaid-utils';
import {
  initOnce,
  resetForThemeChange,
  nextDiagramId,
} from '@/features/conversation/utils/mermaid-service';
import { useSettingsStore, useGlobalSettings } from '@/store';
import { useTranslation } from '@/lib/i18n';
import { contentHash, utf8ByteLength } from '@/lib/utils';
import { Button } from '@/components/ui/button';

/** Diagram sources larger than this are rejected before any render is
 *  scheduled. Mermaid parses synchronously on the main thread with cost that
 *  grows superlinearly with node count, while a legitimate model-emitted
 *  diagram measures well under 2 KiB — 32 KiB leaves an order-of-magnitude
 *  margin above real diagrams yet bounds the worst-case render and the SVG
 *  it produces. Measured in UTF-8 bytes to agree with the backend's
 *  content-length boundaries (see utf8ByteLength). */
const MAX_DIAGRAM_SOURCE_BYTES = 32 * 1024;

/** Per-session render cache: contentHash|theme|isDark -> { svg, errorMessage }.
 *
 *  Rendered SVGs routinely measure an order of magnitude or more above their
 *  source, so an unbounded map would retain megabytes across a long session.
 *  RENDER_CACHE_MAX_ENTRIES caps it: insertion order doubles as recency order
 *  (lookups re-insert their entry), and inserting beyond the cap evicts the
 *  least recently used key. Eviction only affects future lookups — a mounted
 *  component holds its own rendered state. Error entries count toward the
 *  bound so a run of failing diagrams cannot grow the map either. */
const RENDER_CACHE_MAX_ENTRIES = 30;

const renderCache = new Map<string, { svg: string; errorMessage: string | null }>();

/** Cache lookup that refreshes recency (delete + re-insert moves the key to
 *  the end of the Map's insertion order). */
const lookupRender = (key: string): { svg: string; errorMessage: string | null } | undefined => {
  const hit = renderCache.get(key);
  if (hit === undefined) return undefined;
  renderCache.delete(key);
  renderCache.set(key, hit);
  return hit;
};

/** Cache insert that evicts the least recently used entry beyond the bound. */
const rememberRender = (key: string, entry: { svg: string; errorMessage: string | null }): void => {
  renderCache.delete(key);
  renderCache.set(key, entry);
  while (renderCache.size > RENDER_CACHE_MAX_ENTRIES) {
    const oldest = renderCache.keys().next();
    if (oldest.done) break;
    renderCache.delete(oldest.value);
  }
};

/** Clear the render cache (for testing). */
export function clearRenderCache(): void {
  renderCache.clear();
}

interface MermaidRendererProps {
  content: string;
  theme?: 'default' | 'dark' | 'base' | 'forest' | 'neutral';
  className?: string;
}

/** Loading state while mermaid renders. */
const MermaidLoading = ({ className, label }: { className: string; label: string }) => (
  <div
    className={`flex items-center justify-center rounded-md border border-zinc-200 bg-zinc-50 p-8 dark:border-zinc-800 dark:bg-zinc-900 ${className}`}
  >
    <div className="text-body flex items-center gap-3 text-zinc-500 dark:text-zinc-400">
      <div className="h-4 w-4 animate-spin rounded-full border-2 border-current border-bs-transparent" />
      {label}
    </div>
  </div>
);

/** Parses an i18n string containing <code>...</code> tags into JSX with
 *  styled <code> elements, avoiding dangerouslySetInnerHTML. */
const RequirementNote = ({ note }: { note: string }) => {
  const parts = note.split(/(<code>.*?<\/code>)/g);
  return (
    <p className="text-caption mbs-3 text-red-500/80">
      {parts.map((part, i) => {
        const codeMatch = part.match(/^<code>(.*)<\/code>$/);
        if (codeMatch) {
          return (
            <code
              key={i}
              className="rounded bg-red-100 px-1 py-0.5 font-mono text-red-700 dark:bg-red-900/50 dark:text-red-400"
            >
              {codeMatch[1]}
            </code>
          );
        }
        return <React.Fragment key={i}>{part}</React.Fragment>;
      })}
    </p>
  );
};

/** Error state with copy-source action. */
const MermaidError = ({
  error,
  className,
  onCopySource,
  errorTitle,
  copyLabel,
  requirementNote,
}: {
  error: string;
  className: string;
  onCopySource: () => void;
  errorTitle: string;
  copyLabel: string;
  requirementNote: string;
}) => (
  <div
    className={`text-body rounded-md border border-red-200 bg-red-50 p-6 dark:border-red-900 dark:bg-red-950/50 ${className}`}
  >
    <div className="mbe-3 flex items-start justify-between">
      <div className="font-semibold text-red-700 dark:text-red-400">{errorTitle}</div>
      <Button
        variant="outline"
        size="sm"
        onClick={onCopySource}
        className="text-caption rounded-md border-red-200 bg-white px-3 py-1 hover:bg-zinc-100 dark:border-red-800 dark:bg-zinc-800 dark:hover:bg-zinc-700"
      >
        📋 {copyLabel}
      </Button>
    </div>
    <pre className="text-caption overflow-auto rounded-md border border-red-100 bg-white p-4 font-mono whitespace-pre-wrap text-red-600 dark:border-red-900 dark:bg-zinc-950 dark:text-red-500">
      {error}
    </pre>
    {requirementNote && <RequirementNote note={requirementNote} />}
  </div>
);

/** Rendered diagram display. */
const MermaidDiagram = ({
  svg,
  containerRef,
  className,
  ariaLabel,
}: {
  svg: string;
  containerRef: React.RefObject<HTMLDivElement | null>;
  className: string;
  ariaLabel: string;
}) => (
  <div
    ref={containerRef}
    className={`mermaid-container shadow-native mbs-6 mbe-6 flex justify-center overflow-x-auto rounded-md border border-zinc-200 bg-white p-6 dark:border-zinc-800 dark:bg-zinc-950 ${className}`}
    dangerouslySetInnerHTML={{ __html: sanitizeMermaidSvg(svg) }}
    aria-label={ariaLabel}
  />
);

/** Hook encapsulating mermaid rendering state and logic.
 *
 *  Uses a per-instance generation ref to supersede stale async renders:
 *  when content changes mid-render, the generation counter increments and
 *  the in-flight render's result is discarded when it resolves.
 *  Caches rendered SVGs by content hash + theme + isDark to avoid re-rendering
 *  identical diagrams. */
const useMermaidRender = (
  mermaidContent: string,
  theme: MermaidRendererProps['theme'],
  isDark: boolean
) => {
  const containerRef = useRef<HTMLDivElement>(null);
  const [svg, setSvg] = useState('');
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [isRendering, setIsRendering] = useState(false);
  const generationRef = useRef(0);
  const language = useSettingsStore((s) => s.globalSettings.language);
  const { t } = useTranslation(language);
  // Resolved per render for the oversized-source error; the string only
  // changes with the language, so it stays a stable dependency of the render
  // callback below.
  const oversizedMessage = t('settings.markdown.diagramTooLarge');

  // Cache key includes theme and isDark since they affect output
  const cacheKey = useMemo(
    () => `${contentHash(mermaidContent)}|${theme}|${isDark}`,
    [mermaidContent, theme, isDark]
  );

  // Check cache on mount and when cache key changes
  useEffect(() => {
    const cached = lookupRender(cacheKey);
    if (cached) {
      setSvg(cached.svg);
      setErrorMessage(cached.errorMessage);
      setIsRendering(false);
    }
  }, [cacheKey]);

  const renderDiagram = useCallback(async () => {
    if (!mermaidContent) return;

    // Cheap check first: reject oversized sources before scheduling any
    // render work. Superseding the generation here also keeps an in-flight
    // render of the previous content from overwriting this error state when
    // it settles. Not cached — the check is trivial and the message stays
    // fresh if the language changes.
    if (utf8ByteLength(mermaidContent) > MAX_DIAGRAM_SOURCE_BYTES) {
      generationRef.current += 1;
      setSvg('');
      setErrorMessage(oversizedMessage);
      setIsRendering(false);
      return;
    }

    // Check cache again in case it was populated by another instance
    const cached = lookupRender(cacheKey);
    if (cached) {
      setSvg(cached.svg);
      setErrorMessage(cached.errorMessage);
      setIsRendering(false);
      return;
    }

    const generation = ++generationRef.current;
    setSvg('');
    setErrorMessage(null);
    setIsRendering(true);

    const unsupported = detectUnsupportedDiagram(mermaidContent);
    if (unsupported) {
      setErrorMessage(unsupported);
      setIsRendering(false);
      return;
    }

    try {
      initOnce(theme, isDark);
      const id = nextDiagramId();
      const processedContent = preprocessMermaidContent(mermaidContent);

      // Defer the heavy synchronous `mermaid.render` until the main thread is
      // idle so a large diagram can't block streaming token rendering (React
      // C3). `requestIdleCallback` yields between frames; the `setTimeout`
      // fallback covers environments without it (SSR, older WebViews).
      const renderedSvg = await new Promise<string>((resolve, reject) => {
        const run = async () => {
          try {
            const { svg: out } = await mermaid.render(id, processedContent);
            resolve(out);
          } catch (e) {
            reject(e);
          }
        };
        if (typeof requestIdleCallback === 'function') {
          requestIdleCallback(() => void run(), { timeout: 2000 });
        } else {
          void run();
        }
      });

      if (generation !== generationRef.current) return;

      setSvg(renderedSvg);
      setErrorMessage(null);
      // Cache successful render
      rememberRender(cacheKey, { svg: renderedSvg, errorMessage: null });
    } catch (err: unknown) {
      if (generation !== generationRef.current) return;

      const message = err instanceof Error ? err.message : String(err);
      setErrorMessage(message);
      setSvg('');
      // Cache error to avoid re-trying
      rememberRender(cacheKey, { svg: '', errorMessage: message });
    } finally {
      if (generation === generationRef.current) {
        setIsRendering(false);
      }
    }
  }, [mermaidContent, theme, isDark, cacheKey, oversizedMessage]);

  useEffect(() => {
    renderDiagram();
  }, [renderDiagram]);

  return { containerRef, svg, errorMessage, isRendering, t };
};

const SYSTEM_DARK_QUERY = '(prefers-color-scheme: dark)';

/** Tracks the OS color-scheme preference while `active` (theme = 'system'),
 *  re-rendering on appearance flips so themed output never goes stale.
 *  Mirrors the DirectionProvider subscription pattern. No-ops in environments
 *  without matchMedia (SSR, test DOM) and for explicit themes. */
const usePrefersDarkColorScheme = (active: boolean): boolean => {
  const [prefersDark, setPrefersDark] = useState(() => {
    if (!active || typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
      return false;
    }
    return window.matchMedia(SYSTEM_DARK_QUERY).matches;
  });

  useEffect(() => {
    if (!active || typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
      return undefined;
    }
    const mediaQuery = window.matchMedia(SYSTEM_DARK_QUERY);
    // Re-sync on activation: the OS preference may have flipped while the
    // subscription was inactive (e.g. 'light' → 'system').
    setPrefersDark(mediaQuery.matches);
    const handleChange = (event: MediaQueryListEvent) => setPrefersDark(event.matches);
    mediaQuery.addEventListener('change', handleChange);
    return () => mediaQuery.removeEventListener('change', handleChange);
  }, [active]);

  return prefersDark;
};

/** Maps settings theme ('light' | 'dark' | 'system') to mermaid theme + isDark flag. */
const resolveMermaidTheme = (
  settingsTheme: 'light' | 'dark' | 'system',
  systemPrefersDark: boolean
): { mermaidTheme: 'default' | 'dark' | 'base' | 'forest' | 'neutral'; isDark: boolean } => {
  if (settingsTheme === 'dark') {
    return { mermaidTheme: 'dark', isDark: true };
  }
  if (settingsTheme === 'light') {
    return { mermaidTheme: 'default', isDark: false };
  }
  // system - derive from the live OS preference instead of a one-off DOM
  // class read, so appearance flips reach both the rendered diagram and its
  // cache key.
  return { mermaidTheme: systemPrefersDark ? 'dark' : 'default', isDark: systemPrefersDark };
};

const MermaidRenderer: React.FC<MermaidRendererProps> = ({ content, className = '' }) => {
  const mermaidContent = content.trim();
  const globalSettings = useGlobalSettings();
  const systemPrefersDark = usePrefersDarkColorScheme(globalSettings.theme === 'system');
  const { mermaidTheme, isDark } = resolveMermaidTheme(globalSettings.theme, systemPrefersDark);
  const { containerRef, svg, errorMessage, isRendering, t } = useMermaidRender(
    mermaidContent,
    mermaidTheme,
    isDark
  );
  // Only requirementDiagram failures get the strict-keywords note
  const showsRequirementNote = useMemo(
    () => preprocessMermaidContent(mermaidContent).startsWith('requirementDiagram'),
    [mermaidContent]
  );

  // Reset mermaid when theme changes
  useEffect(() => {
    resetForThemeChange(mermaidTheme, isDark);
  }, [mermaidTheme, isDark]);

  const copySource = useCallback(() => {
    if (mermaidContent) {
      navigator.clipboard.writeText(`\`\`\`mermaid\n${mermaidContent}\n\`\`\``);
    }
  }, [mermaidContent]);

  if (!mermaidContent) return null;

  if (isRendering && !svg) {
    return <MermaidLoading className={className} label={t('settings.markdown.renderingDiagram')} />;
  }

  if (errorMessage) {
    return (
      <MermaidError
        error={errorMessage}
        className={className}
        onCopySource={copySource}
        errorTitle={t('settings.markdown.mermaidError')}
        copyLabel={t('settings.markdown.copySource')}
        requirementNote={showsRequirementNote ? t('settings.markdown.requirementNote') : ''}
      />
    );
  }

  return (
    <MermaidDiagram
      svg={svg}
      containerRef={containerRef}
      className={className}
      ariaLabel={t('a11y.mermaidDiagram')}
    />
  );
};

export default React.memo(MermaidRenderer);
