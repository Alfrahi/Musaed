import { beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_SETTINGS, type Conversation, type Message } from '@musaed/contracts';
import { dialogApi, fsApi } from '@/lib/ipc';
import { exportToMarkdown } from './export';

const context = {
  t: (key: string) => key,
  formatDate: (date: number | Date) => new Date(date).toISOString(),
  formatNumber: (num: number) => num.toString(),
};

function makeMessage(content: string, role: Message['role'] = 'assistant'): Message {
  return { id: 'm1', role, content, timestamp: 1767225600000 };
}

function makeConversation(title: string, messages: Message[]): Conversation {
  return {
    id: 'conv1',
    title,
    messages,
    model: 'llama3',
    settings: { ...DEFAULT_SETTINGS },
    createdAt: 1767225600000,
    updatedAt: 1767225600000,
  };
}

async function exportAndCaptureBody(conversation: Conversation): Promise<string> {
  await exportToMarkdown(conversation, context);
  const writeCall = vi.mocked(fsApi.writeTextFile).mock.calls.at(-1);
  expect(writeCall).toBeDefined();
  expect(writeCall?.[0]).toBe('/exports/chat.md');
  return writeCall?.[1] as string;
}

describe('exportToMarkdown', () => {
  beforeEach(() => {
    vi.mocked(dialogApi.saveFile).mockResolvedValue('/exports/chat.md');
  });

  describe('filename sanitization', () => {
    const defaultPathOf = async (title: string): Promise<string> => {
      await exportToMarkdown(makeConversation(title, [makeMessage('hi')]), context);
      const saveCall = vi.mocked(dialogApi.saveFile).mock.calls.at(-1);
      expect(saveCall).toBeDefined();
      return (saveCall?.[0] as { defaultPath: string }).defaultPath;
    };

    it('falls back to a safe constant when the title is dot-only', async () => {
      expect(await defaultPathOf('..')).toBe('conversation.md');
    });

    it('strips leading dots so the name cannot become a hidden dotfile', async () => {
      expect(await defaultPathOf('.hidden notes')).toBe('hidden_notes.md');
    });

    it('strips trailing dots and spaces from the title', async () => {
      expect(await defaultPathOf('Notes...  ')).toBe('Notes.md');
    });

    it('keeps the single underscore degrade for an all-illegal title', async () => {
      expect(await defaultPathOf('???"<>|')).toBe('_.md');
    });

    it('preserves Arabic titles', async () => {
      expect(await defaultPathOf('مرحبا بكم')).toBe('مرحبا_بكم.md');
    });
  });

  describe('message content containment', () => {
    it('escapes a message that starts with a heading marker', async () => {
      const body = await exportAndCaptureBody(
        makeConversation('chat', [makeMessage('# Sneaky heading\nbody')])
      );
      expect(body).toContain('\\# Sneaky heading');
      expect(body).not.toMatch(/^# Sneaky heading$/m);
    });

    it('escapes a message that starts with a horizontal rule marker', async () => {
      const body = await exportAndCaptureBody(
        makeConversation('chat', [makeMessage('---\nrest of the reply')])
      );
      expect(body).toContain('\\---\nrest of the reply');
      expect(body).not.toContain('\n---\nrest of the reply');
    });

    it('escapes message lines that start with a blockquote or code fence', async () => {
      const body = await exportAndCaptureBody(
        makeConversation('chat', [makeMessage('> quoted\n```js\ncode()\n```')])
      );
      expect(body).toContain('\\> quoted');
      expect(body).toContain('\\```js');
      expect(body).not.toMatch(/^> quoted$/m);
      expect(body).not.toMatch(/^```js$/m);
    });

    it('escapes only the line-start marker and leaves inline markers untouched', async () => {
      const body = await exportAndCaptureBody(
        makeConversation('chat', [makeMessage('uses **bold**, a # hash, and\n- a list item')])
      );
      expect(body).toContain('uses **bold**, a # hash, and\n- a list item');
    });
  });

  it('keeps the normal export format unchanged', async () => {
    const conversation = makeConversation('Weekly notes', [
      makeMessage('Hello there', 'user'),
      makeMessage('Hi! Plain reply.'),
    ]);
    conversation.messages[1].evalCount = 11;
    conversation.messages[1].evalDuration = 2_000_000_000;

    const body = await exportAndCaptureBody(conversation);

    expect(body).toBe(
      [
        '# Weekly notes',
        '',
        '**export.model:** llama3',
        '**export.date:** 2026-01-01T00:00:00.000Z',
        '',
        '---',
        '',
        '### export.user',
        '',
        'Hello there',
        '',
        '### export.assistant',
        '',
        'Hi! Plain reply.',
        '',
        '*export.stats: 11 export.tokens, 5.5 export.ts*',
        '',
        '',
      ].join('\n')
    );
  });
});
