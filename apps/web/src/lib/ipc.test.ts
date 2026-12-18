import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// Hoisted mocks

// Mock Tauri core API
vi.mock('@tauri-apps/api/core', () => ({
  invoke: vi.fn(),
}));

// Mock the toast surface so local blocks can be asserted
vi.mock('react-hot-toast', () => ({
  default: { error: vi.fn() },
}));

// Opt out of the global ipc mock so we can test the real implementation
vi.unmock('@/lib/ipc');

// Import the mocked Tauri invoke function (from mocked module)
import { invoke } from '@tauri-apps/api/core';
import toast from 'react-hot-toast';
// Import the real IPC bridge implementation to test
import {
  checkIsTauri,
  ollamaApi,
  chatApi,
  dialogApi,
  storeApi,
  conversationApi,
  fsApi,
} from '@/lib/ipc';
import { BackendErrorCode, DEFAULT_SETTINGS, VALIDATION_LIMITS } from '@musaed/contracts';
import { translate } from '@/lib/i18n';

const validChatArgs = {
  baseUrl: 'http://localhost:11434',
  model: 'llama3.2:latest',
  messages: [{ role: 'user', content: 'hello' }],
  options: {},
  requestId: 'req-1',
};

describe('IPC Bridge', () => {
  beforeEach(() => {
    // Mock Tauri environment — the detection check requires a working
    // invoke bridge, not just the internals object.
    (window as any).__TAURI_INTERNALS__ = { invoke: () => undefined };
    // Reset the invoke mock to a clean state before each test
    (invoke as any).mockReset();
    vi.mocked(toast.error).mockClear();
  });

  afterEach(() => {
    delete (window as any).__TAURI_INTERNALS__;
    vi.clearAllMocks();
  });

  it('detects tauri environment correctly', () => {
    expect(checkIsTauri()).toBe(true);
  });

  it('invokes a command and returns data', async () => {
    const mockModels = [{ name: 'test-model', size: 100, digest: '123', details: {} }];
    vi.mocked(invoke).mockResolvedValue({ success: true, data: mockModels });

    const result = await ollamaApi.getModels('http://localhost:11434');
    expect(result).toEqual(mockModels);
    expect(invoke).toHaveBeenCalledWith('cmd_ollama_get_models', {
      baseUrl: 'http://localhost:11434',
    });
  });

  it('passes backend payloads through without re-validating domain shapes', async () => {
    // The Rust command structs (serde) are authoritative for data shapes;
    // the transport only checks the response envelope.
    const domainShaped = [{ name: 42, size: 'big', totallyUnknownField: true }];
    vi.mocked(invoke).mockResolvedValue({ success: true, data: domainShaped });

    const result = await ollamaApi.getModels('http://localhost:11434');
    expect(result).toEqual(domainShaped);
  });

  it('normalizes a void-style success (data: null) to true', async () => {
    vi.mocked(invoke).mockResolvedValue({ success: true, data: null, error: null });

    const result = await ollamaApi.abortPull('llama3:8b');
    expect(result).toBe(true);
  });

  it('keeps null data as null on typed (non-void) commands', async () => {
    // A null payload on a typed command is a contract anomaly; forwarding
    // it as `null` sends callers into their designed failure handling
    // (falsy checks, `?? fallback`) instead of a lying `true`.
    vi.mocked(invoke).mockResolvedValue({ success: true, data: null, error: null });

    await expect(ollamaApi.deleteModel('http://localhost:11434', 'llama3:8b')).resolves.toBeNull();
    await expect(dialogApi.ask('t', 'm')).resolves.toBeNull();
  });

  it('handles backend errors gracefully', async () => {
    vi.mocked(invoke).mockResolvedValue({
      success: false,
      error: {
        code: BackendErrorCode.OllamaUnavailable,
        message: 'Ollama is down',
      },
    });

    const result = await ollamaApi.getModels('http://localhost:11434');
    expect(result).toBeNull();
  });

  it('shows a translated error when a file read exceeds the size limit', async () => {
    vi.mocked(invoke).mockResolvedValue({
      success: false,
      error: {
        code: BackendErrorCode.FileTooLarge,
        message: 'File exceeds the 10485760 byte read limit',
      },
    });

    const result = await fsApi.readTextFile('/granted/large.txt');

    expect(result).toBeNull();
    expect(toast.error).toHaveBeenCalledWith(translate('error.fileTooLarge', 'en'));
  });

  it('rejects malformed response envelopes with a typed IPC error', async () => {
    vi.mocked(invoke).mockResolvedValue('not-an-envelope');
    await expect(ollamaApi.getModels('http://localhost:11434')).rejects.toMatchObject({
      code: BackendErrorCode.InvalidResponse,
    });

    vi.mocked(invoke).mockResolvedValue({ success: 'yes', data: null });
    await expect(ollamaApi.getModels('http://localhost:11434')).rejects.toMatchObject({
      code: BackendErrorCode.InvalidResponse,
    });
  });

  it('calls cmd_ollama_abort_pull with the model name', async () => {
    vi.mocked(invoke).mockResolvedValue({ success: true, data: null });

    await ollamaApi.abortPull('llama3:8b');

    expect(invoke).toHaveBeenCalledWith('cmd_ollama_abort_pull', {
      name: 'llama3:8b',
    });
  });

  it('blocks structurally invalid arguments locally with a toast', async () => {
    // Empty model name fails the presence check before the boundary.
    const result = await ollamaApi.abortPull('');

    expect(result).toBeNull();
    expect(invoke).not.toHaveBeenCalled();
    expect(toast.error).toHaveBeenCalledTimes(1);
  });

  it('blocks oversized message content locally with a toast', async () => {
    const result = await chatApi.chat({
      ...validChatArgs,
      messages: [
        { role: 'user', content: 'x'.repeat(VALIDATION_LIMITS.MAX_MESSAGE_CONTENT_LEN + 1) },
      ],
    });

    expect(result).toBeNull();
    expect(invoke).not.toHaveBeenCalled();
    expect(toast.error).toHaveBeenCalledTimes(1);
  });

  it('delegates model-name format validation to the backend', async () => {
    // Character-set rules are not duplicated in the browser: the request
    // reaches Rust, whose rejection surfaces as a backend-error result.
    vi.mocked(invoke).mockResolvedValue({
      success: false,
      error: { code: BackendErrorCode.InvalidInput, message: 'Invalid model name' },
    });

    const result = await ollamaApi.abortPull('bad name with spaces!');

    expect(invoke).toHaveBeenCalledWith('cmd_ollama_abort_pull', { name: 'bad name with spaces!' });
    expect(result).toBeNull();
    expect(toast.error).toHaveBeenCalledTimes(1);
  });

  it('keeps null results for locally consumed nullable commands', async () => {
    // A dismissed save dialog is a meaningful null, not a void success.
    vi.mocked(invoke).mockResolvedValue({ success: true, data: null });
    await expect(dialogApi.saveFile({})).resolves.toBeNull();
    await expect(storeApi.get('logs.json', 'entries')).resolves.toBeNull();

    // The retained local checks still reject wrong-typed payloads.
    vi.mocked(invoke).mockResolvedValue({ success: true, data: 7 });
    await expect(dialogApi.saveFile({})).rejects.toMatchObject({
      code: BackendErrorCode.InvalidResponse,
    });

    vi.mocked(invoke).mockResolvedValue({ success: true, data: { a: 1 } });
    await expect(storeApi.get('logs.json', 'entries')).resolves.toEqual({ a: 1 });
  });

  it('runs the real new-conversation payload through the structural gate', async () => {
    // The transport's conversation gate hand-pins the serde-required shape
    // (including all 20 settings fields). Round-tripping the exact payload
    // the new-chat flow sends — built from the shipped DEFAULT_SETTINGS —
    // turns contract drift into a failing test instead of a broken button.
    vi.mocked(invoke).mockResolvedValue({ success: true, data: 'created-id' });

    const conversation = {
      id: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
      title: 'New chat',
      model: 'llama3.2:latest',
      settings: DEFAULT_SETTINGS,
      createdAt: 1_700_000_000_000,
      updatedAt: 1_700_000_000_000,
      messages: [],
    };

    await expect(conversationApi.createConversation(conversation)).resolves.toBe('created-id');
    expect(invoke).toHaveBeenCalledWith('cmd_conversation_create', {
      conversation,
    });
  });

  it('blocks a conversation payload missing a required settings field', async () => {
    vi.mocked(invoke).mockResolvedValue({ success: true, data: 'created-id' });

    // Deliberately incomplete payload — the cast marks the type violation
    // the runtime structural gate must catch.
    const { closeToTray: _dropped, ...partialSettings } = DEFAULT_SETTINGS;
    const partialConversation = {
      id: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
      title: 'New chat',
      model: 'llama3.2:latest',
      settings: partialSettings,
      createdAt: 1_700_000_000_000,
      updatedAt: 1_700_000_000_000,
      messages: [],
    } as unknown as Parameters<typeof conversationApi.createConversation>[0];
    const result = await conversationApi.createConversation(partialConversation);

    expect(result).toBeNull();
    expect(invoke).not.toHaveBeenCalled();
    expect(toast.error).toHaveBeenCalledTimes(1);
  });
});
