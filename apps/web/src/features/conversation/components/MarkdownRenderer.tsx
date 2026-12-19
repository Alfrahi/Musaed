'use client';

import React, { useMemo, useCallback } from 'react';
import dynamic from 'next/dynamic';
import ReactMarkdown, { type ExtraProps } from 'react-markdown';
import toast from 'react-hot-toast';
import remarkGfm from 'remark-gfm';
import remarkMath from 'remark-math';
import rehypeHighlight from 'rehype-highlight';
import rehypeKatex from 'rehype-katex';
import type { PluggableList } from 'unified';
import 'highlight.js/styles/github-dark.css';

import CodeBlock from './CodeBlock';
import remarkLatexNormalize from '@/features/conversation/utils/remark-latex-normalize';
import { openerApi } from '@/lib/ipc';
import { logger } from '@/lib/logger';
import { resolveAllowedHref } from '@/lib/url-allowlist';
import { useSettingsStore } from '@/store';
import { useTranslation } from '@/lib/i18n';

const MermaidRenderer = dynamic(() => import('./MermaidRenderer'), {
  ssr: false,
  loading: () => (
    <div className="animate-pulse rounded-md border border-zinc-200 bg-zinc-50 p-4 dark:border-zinc-800 dark:bg-zinc-900/50">
      <div className="mbe-2 h-4 w-1/3 rounded bg-zinc-200 dark:bg-zinc-700" />
      <div className="h-4 w-2/3 rounded bg-zinc-200 dark:bg-zinc-700" />
    </div>
  ),
});

const KaTeXStyles = dynamic(() => import('./KaTeXStyles'), { ssr: false });

interface MarkdownRendererProps {
  /** Markdown content to render (may contain LaTeX) */
  content: string;
}

/** Build remark plugins list based on settings. */
const useRemarkPlugins = (enableLatex: boolean): PluggableList =>
  useMemo(() => {
    const plugins: PluggableList = [remarkGfm];
    if (enableLatex) {
      plugins.push(remarkLatexNormalize);
      plugins.push([remarkMath, { singleDollarTextMath: true }]);
    }
    return plugins;
  }, [enableLatex]);

/** Build rehype plugins list based on settings. */
const useRehypePlugins = (enableLatex: boolean): PluggableList =>
  useMemo(() => {
    const plugins: PluggableList = [rehypeHighlight];
    if (enableLatex) {
      plugins.push([
        rehypeKatex,
        {
          errorColor: '#ef4444',
          trust: false,
        },
      ]);
    }
    return plugins;
  }, [enableLatex]);

/** Markdown component renderers for custom styling and behavior. */
const useMarkdownComponents = (
  enableMermaid: boolean,
  handleLinkClick: (e: React.MouseEvent<HTMLAnchorElement>, href: string) => Promise<void>,
  t: (k: string) => string
) =>
  useMemo(
    () => ({
      p: ({ children }: { children?: React.ReactNode }) => (
        <div className="mbe-4 leading-relaxed last:mbe-0" dir="auto">
          {children}
        </div>
      ),
      pre: ({ children }: { children?: React.ReactNode }) => <>{children}</>,
      ul: ({ children }: { children?: React.ReactNode }) => (
        <ul className="mbe-4 list-disc space-y-1 ps-6">{children}</ul>
      ),
      ol: ({ children }: { children?: React.ReactNode }) => (
        <ol className="mbe-4 list-decimal space-y-1 ps-6">{children}</ol>
      ),
      li: ({ children }: { children?: React.ReactNode }) => <li className="mbe-1">{children}</li>,
      blockquote: ({ children }: { children?: React.ReactNode }) => (
        <blockquote className="border-is-4 mbe-4 border-zinc-200 ps-4 text-zinc-500 italic dark:border-zinc-800">
          {children}
        </blockquote>
      ),
      // react-markdown passes its internal hast `node` object to custom
      // components (passNode); destructuring it out keeps that metadata off
      // the rendered DOM element — spreading it would serialize the object
      // into a `node` attribute.
      a: ({
        href,
        children,
        node: _node,
        ...props
      }: React.ComponentPropsWithoutRef<'a'> & ExtraProps) => {
        const safeHref = resolveAllowedHref(href);
        if (!safeHref) {
          return (
            <span
              className="cursor-not-allowed font-medium text-zinc-500"
              title={t('error.unsupportedLink')}
            >
              {children}
            </span>
          );
        }
        return (
          <a
            href={safeHref}
            onClick={(e) => handleLinkClick(e, href || '')}
            className="cursor-pointer font-medium text-blue-600 transition-colors hover:underline dark:text-blue-400"
            target="_blank"
            rel="noopener noreferrer"
            {...props}
          >
            {children}
          </a>
        );
      },
      // Same hast-node exclusion as the link renderer above.
      code: ({
        className,
        children,
        node: _node,
        ...props
      }: React.HTMLAttributes<HTMLElement> & ExtraProps) => {
        const match = /language-(\w+)/.exec(className || '');
        const language = match ? match[1] : '';

        if (enableMermaid && language === 'mermaid')
          return <MermaidRenderer content={String(children ?? '')} />;
        if (match) return <CodeBlock language={language} value={children} />;

        return (
          <code
            className="text-body rounded bg-zinc-100 px-1.5 py-0.5 font-mono text-blue-600 dark:bg-zinc-800 dark:text-blue-400"
            {...props}
          >
            {children}
          </code>
        );
      },
    }),
    [enableMermaid, handleLinkClick, t]
  );

const MarkdownRenderer = ({ content }: MarkdownRendererProps) => {
  const globalSettings = useSettingsStore((s) => s.globalSettings);
  const { t } = useTranslation(globalSettings.language);

  const remarkPlugins = useRemarkPlugins(globalSettings.enableLatex);
  const rehypePlugins = useRehypePlugins(globalSettings.enableLatex);

  const handleLinkClick = useCallback(
    async (e: React.MouseEvent<HTMLAnchorElement>, href: string) => {
      const safeHref = resolveAllowedHref(href);
      if (!safeHref) {
        e.preventDefault();
        return;
      }
      e.preventDefault();
      try {
        // Quiet at the transport layer: the click handler owns the user-facing
        // outcome, so a refused open is reported once below with the dedicated
        // message instead of the transport's generic envelope-error toast.
        const opened = await openerApi.openUrl(safeHref, { quiet: true });
        // Truthy only when the backend opener actually opened the URL; any
        // other resolution means the authoritative allowlist (or the missing
        // opener of a non-Tauri environment) refused it. State that outcome
        // instead of leaving a clickable-looking dead link.
        if (!opened) {
          toast.error(t('error.unsupportedLink'));
        }
      } catch (err) {
        // Transport-level failure (timeout, malformed response): the open did
        // not happen. Log it so the rejection is never unhandled.
        logger.error('Failed to open external link:', { error: String(err) });
      }
    },
    [t]
  );

  const components = useMarkdownComponents(globalSettings.enableMermaid, handleLinkClick, t);

  // Memoize the parsed markdown element keyed on content + settings. When a
  // finished message re-renders due to unrelated state churn (another message
  // streaming, scroll, theme), unchanged content skips the full remark/rehype
  // re-parse (React C3).
  const rendered = useMemo(
    () => (
      <ReactMarkdown
        remarkPlugins={remarkPlugins}
        rehypePlugins={rehypePlugins}
        components={components}
      >
        {content}
      </ReactMarkdown>
    ),
    [content, remarkPlugins, rehypePlugins, components]
  );

  return (
    <>
      {globalSettings.enableLatex && <KaTeXStyles />}
      {rendered}
    </>
  );
};

export default React.memo(MarkdownRenderer);
