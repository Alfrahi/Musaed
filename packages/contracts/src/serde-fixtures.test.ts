import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { z } from 'zod';

import { ChatSettingsSchema, ConversationSchema, MessageSchema } from './index';

/**
 * The JSON files under `src-tauri/tests/fixtures/` are the canonical
 * serialized form of the core conversation structs (`Message`,
 * `Conversation`, `ChatSettings`) as the Rust backend emits them over IPC.
 * The Rust suite (`src-tauri/tests/serde_fixtures.rs`) pins its serde output
 * to those files; this suite pins the zod schemas to the same files. A field
 * rename or type change on either side therefore fails at least one suite.
 *
 * Parsing alone is not enough: `z.object` strips unknown keys and fills
 * defaulted fields, so a producing-side rename could silently vanish. Each
 * test also requires the parsed result to deep-equal the fixture verbatim,
 * so every field must survive the round trip.
 *
 * Fields that live only on the TypeScript side — the ephemeral `stopped`
 * UI marker on `Message` — are optional (`nullish`) in the zod schema, so
 * Rust output that omits them still validates; the verbatim round-trip pin
 * covers exactly the fields that cross the IPC boundary.
 */

// Resolved from this file's directory (vitest provides `__dirname`), not the
// process working directory, so the suite runs from any workspace root.
const FIXTURES_DIR = path.resolve(__dirname, '../../../src-tauri/tests/fixtures');

function loadFixture(fileName: string): Record<string, unknown> {
  const raw = readFileSync(path.join(FIXTURES_DIR, fileName), 'utf-8');
  return JSON.parse(raw) as Record<string, unknown>;
}

function expectParsedFixtureEqualsInput<S extends z.ZodType>(
  schema: S,
  fileName: string
): z.infer<S> {
  const fixture = loadFixture(fileName);
  const result = schema.safeParse(fixture);
  if (!result.success) {
    const issues = result.error.issues
      .map((issue) => `${issue.path.join('.')}: ${issue.message}`)
      .join('; ');
    throw new Error(`fixture ${fileName} no longer matches the schema: ${issues}`);
  }
  expect(result.data).toEqual(fixture);
  return result.data;
}

describe('Rust-serde JSON fixtures vs zod schemas', () => {
  it('message with every optional field parses and round-trips the fixture verbatim', () => {
    expectParsedFixtureEqualsInput(MessageSchema, 'message_full.json');
  });

  it('message without optional fields parses and round-trips the fixture verbatim', () => {
    expectParsedFixtureEqualsInput(MessageSchema, 'message_minimal.json');
  });

  it('chat settings parse and round-trip the fixture verbatim', () => {
    expectParsedFixtureEqualsInput(ChatSettingsSchema, 'chat_settings.json');
  });

  it('conversation with messages parses and round-trips the fixture verbatim', () => {
    const parsed = expectParsedFixtureEqualsInput(ConversationSchema, 'conversation_full.json');
    // The populated conversation nests both message variants, so the nested
    // `messages` path of ConversationSchema is exercised too.
    expect(parsed.messages).toHaveLength(2);
    expect(parsed.messages[0].ragSources).toHaveLength(1);
    expect(parsed.messages[1].requestId).toBeUndefined();
  });

  it('conversation with default settings and no messages parses and round-trips the fixture verbatim', () => {
    expectParsedFixtureEqualsInput(ConversationSchema, 'conversation_minimal.json');
  });
});
