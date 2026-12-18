'use client';

/**
 * CSS-only side-effect component for KaTeX.
 *
 * Importing the stylesheet here (rather than globally) keeps KaTeX's CSS in a
 * chunk that loads only when the LaTeX-aware markdown renderer actually mounts
 * with LaTeX enabled.
 */
import 'katex/dist/katex.min.css';

const KaTeXStyles = () => null;

export default KaTeXStyles;
