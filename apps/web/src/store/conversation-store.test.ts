import { describe, it, expect, beforeEach, beforeAll } from 'vitest';
import { DEFAULT_SETTINGS } from '@musaed/contracts';
import { useConversationStore, type ConversationMetadata } from './conversation-store';
import { getLastActiveConversationId } from '@/lib/last-active-conversation';

// Mock Tauri environment
beforeEach(() => {
  (window as any).__TAURI_INTERNALS__ = { invoke: () => undefined };
});

describe('Conversation Store Exports', () => {
  it('should export all required hooks and selectors from conversation store', async () => {
    const store = await import('./index');

    expect(store.useConversationStore).toBeDefined();
    expect(store.useUpdateConversation).toBeDefined();
    expect(store.useBatchUpdate).toBeDefined();
    expect(store.selectCurrentConversation).toBeDefined();
    expect(store.selectFilteredConversations).toBeDefined();
  });

  it('should export message store hooks', async () => {
    const store = await import('./index');

    expect(store.useMessageStore).toBeDefined();
    expect(store.selectMessages).toBeDefined();
  });

  it('should export streaming store hooks and selectors', async () => {
    const store = await import('./index');

    expect(store.useStreamingStore).toBeDefined();
    expect(store.selectLiveContent).toBeDefined();
    expect(store.selectIsLiveStreaming).toBeDefined();
    expect(store.selectActiveRequestId).toBeDefined();
  });
});

// Round-trip legacy persisted shapes through the v2 migration introduced for
// the structured `Message.error` field (STANDARDS §9).
// The conversation store persists `ConversationMetadata` only — messages live
// in Rust SQLite — so the migration is a defensive identity pass-through that
// must not invent or drop fields.
describe('Conversation Store migrations', () => {
  let MIGRATIONS: any;
  let VERSION: number;
  beforeAll(async () => {
    const mod = await import('./conversation-store');
    MIGRATIONS = mod.__test_CONVERSATION_MIGRATIONS;
    VERSION = mod.__test_CONVERSATION_STORE_VERSION;
  });

  it('exposes the current store schema version', () => {
    expect(VERSION).toBe(4);
    expect(typeof MIGRATIONS[VERSION]).toBe('function');
  });

  it('round-trips a v1 persisted shape through the v4 migration unchanged', () => {
    const legacy = {
      conversations: { c1: { id: 'c1', title: 'Old', model: 'llama2' } },
      conversationIds: ['c1'],
      currentConversationId: 'c1',
      searchQuery: '',
    };

    // v1 → v4: messages were never persisted here, so the migration must not
    // invent or drop fields. Old-shape `ConversationMetadata` round-trips
    // with `error` and `stopped` left undefined (handled on the Rust side per STANDARDS §10).
    const fromV1 = MIGRATIONS[1](legacy) as typeof legacy;
    const fromV2 = MIGRATIONS[2](legacy) as typeof legacy;
    const fromV3 = MIGRATIONS[3](legacy) as typeof legacy;
    const fromV4 = MIGRATIONS[4](legacy) as typeof legacy;

    expect(fromV1).toEqual(legacy);
    expect(fromV2).toEqual(legacy);
    expect(fromV3).toEqual(legacy);
    expect(fromV4).toEqual(legacy);
    expect('error' in fromV4.conversations.c1).toBe(false);
  });

  it('coerces a malformed persisted value back to the default state shape', () => {
    const migrated = MIGRATIONS[3](null) as {
      conversations: unknown;
      conversationIds: unknown;
      currentConversationId: unknown;
      searchQuery: unknown;
    };

    expect(migrated.conversations).toEqual({});
    expect(migrated.conversationIds).toEqual([]);
    expect(migrated.currentConversationId).toBeNull();
    expect(migrated.searchQuery).toBe('');
  });
});

// The store owns the "last active conversation" persistence: both write
// paths (the direct setter and batch updates) mirror the id to localStorage
// in the same synchronous step as the state change, so boot restore can read
// it back and a crash can never leave the mirror pointing at a different
// conversation than the store holds.
describe('Conversation Store active-conversation write-through', () => {
  const metadata = (id: string): ConversationMetadata => ({
    id,
    title: `Conversation ${id}`,
    model: 'llama3',
    settings: { ...DEFAULT_SETTINGS },
    createdAt: 1,
    updatedAt: 1,
  });

  beforeEach(() => {
    localStorage.clear();
    useConversationStore.setState({
      conversations: {},
      conversationIds: [],
      currentConversationId: null,
      searchQuery: '',
    });
  });

  it('persists the id when setCurrentConversationId opens a conversation', () => {
    useConversationStore.getState().setCurrentConversationId('c1');

    expect(useConversationStore.getState().currentConversationId).toBe('c1');
    expect(getLastActiveConversationId()).toBe('c1');
  });

  it('clears the persisted id when the active conversation is set to null', () => {
    useConversationStore.getState().setCurrentConversationId('c1');
    useConversationStore.getState().setCurrentConversationId(null);

    expect(getLastActiveConversationId()).toBeNull();
  });

  it('persists the id when a batch update changes the active conversation', () => {
    useConversationStore.getState().batchUpdate(() => ({
      conversations: { c1: metadata('c1'), c2: metadata('c2') },
      conversationIds: ['c1', 'c2'],
      currentConversationId: 'c2',
    }));

    expect(getLastActiveConversationId()).toBe('c2');
  });

  it('clears the persisted id when a batch update wipes the conversation list', () => {
    useConversationStore.getState().setCurrentConversationId('c1');

    useConversationStore.getState().batchUpdate(() => ({
      conversations: {},
      conversationIds: [],
      currentConversationId: null,
    }));

    expect(useConversationStore.getState().currentConversationId).toBeNull();
    expect(getLastActiveConversationId()).toBeNull();
  });

  it('leaves the persisted id alone when a batch update keeps the active conversation', () => {
    useConversationStore.getState().setCurrentConversationId('c1');

    // Metadata-only update (rename): the active conversation is unchanged,
    // so the mirror must keep pointing at it.
    useConversationStore.getState().batchUpdate((state) => ({
      conversations: { c1: { ...state.conversations.c1, title: 'Renamed' } },
    }));

    expect(useConversationStore.getState().currentConversationId).toBe('c1');
    expect(getLastActiveConversationId()).toBe('c1');
  });
});
