'use client';

import { type Conversation, stripThinkingBlocks } from '@musaed/contracts';
import { dialogApi, fsApi, checkIsTauri } from '@/lib/ipc';

interface ExportContext {
  t: (key: string) => string;
  formatDate: (date: number | Date) => string;
  formatNumber: (num: number, options?: Intl.NumberFormatOptions) => string;
}

/**
 * Sanitizes a string for use as a filename while preserving Unicode (Arabic, etc.)
 */
const sanitizeFilename = (title: string): string => {
  // Dots and spaces at either edge survive the illegal-character pass below
  // and would produce degenerate names: a dot-only title yields files like
  // "...md", a dot-leading one hides as a dotfile (".note.md") in the save
  // dialog. Strip them from the raw title first (the pass turns spaces into
  // underscores, which would shield them from a later strip) without touching
  // interior or underscore characters.
  const edged = title.replace(/^[.\s]+|[.\s]+$/g, '');
  // Remove control characters and illegal filename characters: \ / : * ? " < > |
  // Also trim and replace multiple spaces/underscores with a single one
  const cleaned = edged
    .replace(/[\\/:*?"<>|\x00-\x1F\x80-\x9F]/g, '_')
    .replace(/\s+/g, '_')
    .replace(/_+/g, '_')
    .trim();
  // A title consisting only of dots and whitespace (or an empty title)
  // sanitizes to nothing usable and falls back to a safe constant instead of
  // a degenerate filename.
  return cleaned.length > 0 ? cleaned : 'conversation';
};

/**
 * Escapes the structural Markdown markers that would otherwise be parsed as
 * document structure when a message line begins with one. Exported bodies are
 * concatenated under `### {role}` section headings, so a message line starting
 * with a heading marker, a blockquote, a thematic break (`---`/`***`), or a
 * code fence would merge (or re-interpret surrounding content) into the
 * export's own heading/section layout. The single containment rule: when a
 * line STARTS with one of those markers, prefix its first character with a
 * backslash so the marker renders as literal text; markers appearing
 * mid-line, and lines with any other leading character, are left untouched.
 */
const escapeStructuralLineStarts = (content: string): string =>
  content.replace(/^(#|>|-{3,}|\*{3,}|`{3,})/gm, '\\$1');

export const exportToMarkdown = async (conversation: Conversation, context: ExportContext) => {
  const { t, formatDate, formatNumber } = context;

  let markdown = `# ${conversation.title}\n\n`;
  markdown += `**${t('export.model')}:** ${conversation.model}\n`;
  markdown += `**${t('export.date')}:** ${formatDate(conversation.createdAt)}\n\n`;
  markdown += `---\n\n`;

  conversation.messages.forEach((msg) => {
    const role = msg.role === 'user' ? t('export.user') : t('export.assistant');

    const cleanContent = stripThinkingBlocks(msg.content);

    if (cleanContent) {
      markdown += `### ${role}\n\n${escapeStructuralLineStarts(cleanContent)}\n\n`;

      if (msg.evalCount && msg.evalDuration) {
        const speed = msg.evalCount / (msg.evalDuration / 1e9);
        const speedStr = formatNumber(speed, { maximumFractionDigits: 1 });
        markdown += `*${t('export.stats')}: ${formatNumber(msg.evalCount)} ${t('export.tokens')}, ${speedStr} ${t('export.ts')}*\n\n`;
      }
    }
  });

  const safeTitle = sanitizeFilename(conversation.title || 'chat');
  const fileName = `${safeTitle}.md`;

  if (!checkIsTauri()) {
    const blob = new Blob([markdown], { type: 'text/markdown' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = fileName;
    a.click();
    URL.revokeObjectURL(url);
    return;
  }

  const filePath = await dialogApi.saveFile({
    filters: [{ name: 'Markdown', extensions: ['md'] }],
    defaultPath: fileName,
  });

  if (filePath) {
    await fsApi.writeTextFile(filePath, markdown);
  }
};
