import { test, expect, type Page } from '@playwright/test';

import {
  BRIDGE_FLAG_QUERY,
  emitBridgeEvent,
  installTauriBridge,
  readBridgeState,
  readScriptedConversation,
  setBridgeModels,
  waitForBridgeCall,
} from './tauri-bridge';

/**
 * Functional end-to-end journeys for the critical user paths.
 *
 * The app runs in browser-preview mode under Playwright (no Rust backend),
 * so every journey arms the scripted Tauri bridge (`./tauri-bridge`) via the
 * explicit `?e2eBridge=1` navigation flag: the REAL transport, event hooks,
 * stores, and UI run unmocked against a scripted backend whose command
 * table and event channel the test controls. The visual regression suite is
 * a separate spec file and is untouched by these journeys.
 */

/** Stream-token payload matching the contracts OllamaToken event schema. */
const emitStreamToken = (
  page: Page,
  requestId: string,
  content: string,
  done: boolean
): Promise<void> =>
  emitBridgeEvent(page, 'ollama-token', {
    requestId,
    done,
    message: { role: 'assistant', content },
  });

/** Waits for store rehydration, direction sync, and the chat window mount. */
const waitForAppStable = async (page: Page): Promise<void> => {
  await page.waitForFunction(
    () => (window as unknown as { __MUSAED_HYDRATED__?: boolean }).__MUSAED_HYDRATED__ === true,
    undefined,
    { timeout: 30000 }
  );
  await page.waitForSelector('html[dir]', { state: 'attached', timeout: 15000 });
  // The homepage is the only route; the chat window is dynamically imported.
  await page.waitForSelector('[data-testid="chat-window"]', {
    state: 'attached',
    timeout: 15000,
  });
};

/** Navigates with the bridge armed and waits for the app to settle. */
const gotoWithBridge = async (page: Page): Promise<void> => {
  await page.goto(`/?${BRIDGE_FLAG_QUERY}=1`, {
    waitUntil: 'domcontentloaded',
    timeout: 60000,
  });
  await waitForAppStable(page);
};

/** Types a prompt into the compose surface and submits it. */
const sendMessage = async (page: Page, prompt: string): Promise<void> => {
  await page.getByPlaceholder('Ask anything...').fill(prompt);
  await page.getByRole('button', { name: 'Send message' }).click();
};

test.describe('Functional journeys with the scripted backend bridge', () => {
  // Mirrors the visual suite's determinism technique: skip JS-driven
  // entrance animations so visibility assertions track data, not motion.
  test.use({ reducedMotion: 'reduce' });

  test.beforeEach(async ({ page }) => {
    await installTauriBridge(page);
    await gotoWithBridge(page);
  });

  test('streams a reply to completion and round-trips it through the scripted backend after reload', async ({
    page,
  }) => {
    await sendMessage(page, 'Draft a release checklist');

    // The chat request carries the app-generated request id the stream
    // events must address; wait for it before emitting any tokens.
    const chatCall = await waitForBridgeCall(page, 'cmd_ollama_chat');
    const requestId = String(chatCall.args.requestId);

    // Stream the reply in two batches and assert the live render between
    // them (the renderer coalesces tokens, so batch-level granularity is
    // the contract, not per-token DOM updates).
    await emitStreamToken(page, requestId, 'Checklist step one:', false);
    await expect(page.getByText('Checklist step one:')).toBeVisible();
    await emitStreamToken(page, requestId, ' tag the build.', false);
    await emitStreamToken(page, requestId, '', true);

    // Completion flushes the streamed content into the assistant message
    // and persists it through the scripted append command.
    await expect(page.getByText('Checklist step one: tag the build.')).toBeVisible();
    await expect
      .poll(async () => {
        const conversation = await readScriptedConversation(page);
        return (
          conversation?.messages.some(
            (message) =>
              message.role === 'assistant' &&
              message.content === 'Checklist step one: tag the build.'
          ) ?? false
        );
      })
      .toBe(true);

    // The completion also triggers auto-titling, which round-trips through
    // the scripted conversation-update command before the reload.
    await expect
      .poll(async () => (await readScriptedConversation(page))?.title ?? '')
      .toBe('Scripted Reply Title');

    // Reload: the persisted conversation must come back through the
    // scripted backend, not from page state. The message DOM only renders
    // after the boot-time conversation fetch resolves, so asserting on the
    // rendered text first proves the scripted conversation_get supplied it.
    await page.reload({ waitUntil: 'domcontentloaded' });
    await waitForAppStable(page);

    await expect(page.getByText('Draft a release checklist')).toBeVisible();
    await expect(page.getByText('Checklist step one: tag the build.')).toBeVisible();
    await expect(page.getByText('Scripted Reply Title')).toBeVisible();
    const reloadedState = await readBridgeState(page);
    expect(reloadedState?.calls.some((call) => call.command === 'cmd_conversation_get')).toBe(true);
  });

  test('surfaces a terminal stream error as a toast and persists the partial reply across reload', async ({
    page,
  }) => {
    await sendMessage(page, 'How do retries work?');
    const chatCall = await waitForBridgeCall(page, 'cmd_ollama_chat');
    const requestId = String(chatCall.args.requestId);

    await emitStreamToken(page, requestId, 'Retries back off', false);
    await expect(page.getByText('Retries back off')).toBeVisible();

    // Terminal error mid-stream: the partial content is flushed into the
    // assistant message, the failure is reported, and the stream resolves.
    await emitBridgeEvent(page, 'ollama-error', {
      code: 'NETWORK_ERROR',
      message: 'Ollama connection lost',
      requestId,
      isRetryable: true,
    });
    await expect(page.getByText('Error: Ollama connection lost')).toBeVisible();
    await expect
      .poll(async () => {
        const conversation = await readScriptedConversation(page);
        return (
          conversation?.messages.some(
            (message) => message.role === 'assistant' && message.content === 'Retries back off'
          ) ?? false
        );
      })
      .toBe(true);

    await page.reload({ waitUntil: 'domcontentloaded' });
    await waitForAppStable(page);

    await expect(page.getByText('How do retries work?')).toBeVisible();
    await expect(page.getByText('Retries back off')).toBeVisible();
  });

  test('stop button aborts the backend request and persists the partial reply', async ({
    page,
  }) => {
    await sendMessage(page, 'Name the validation gates');
    const chatCall = await waitForBridgeCall(page, 'cmd_ollama_chat');
    const requestId = String(chatCall.args.requestId);

    await emitStreamToken(page, requestId, 'Gates: types, lint,', false);
    await expect(page.getByText('Gates: types, lint,')).toBeVisible();

    // Stopping cancels the backend request for THIS stream's request id,
    // then tears the stream down with the partial content persisted.
    await page.getByRole('button', { name: 'Stop', exact: true }).click();

    const abortCall = await waitForBridgeCall(page, 'cmd_ollama_abort_chat');
    expect(abortCall.args.requestId).toBe(requestId);

    await expect(page.getByText('Stopped by user')).toBeVisible();
    await expect(page.getByText('Gates: types, lint,')).toBeVisible();
    await expect
      .poll(async () => {
        const conversation = await readScriptedConversation(page);
        return (
          conversation?.messages.some(
            (message) => message.role === 'assistant' && message.content === 'Gates: types, lint,'
          ) ?? false
        );
      })
      .toBe(true);

    // The compose surface returns to the send control once the stream is
    // no longer active.
    await expect(page.getByRole('button', { name: 'Send message' })).toBeVisible();
  });

  test('model pull shows progress, reaches the success terminal state, and refreshes the installed models', async ({
    page,
  }) => {
    await page.getByRole('button', { name: 'Library' }).click();
    await expect(page.getByRole('heading', { name: 'Model Manager' })).toBeVisible();

    const card = page
      .locator('div.group')
      .filter({ has: page.getByRole('heading', { name: 'llama3.2', exact: true }) })
      .last();
    await card.getByRole('button', { name: 'Pull Model' }).click();

    const pullCall = await waitForBridgeCall(page, 'cmd_ollama_pull_model');
    expect(pullCall.args.name).toBe('llama3.2');

    // Progress events drive the card's live percentage readout.
    await emitBridgeEvent(page, 'pull-progress', {
      name: 'llama3.2',
      status: 'downloading',
      completed: 500,
      total: 1000,
    });
    await expect(card.getByText('50%')).toBeVisible();

    // Success terminal: the card reports completion, then clears back to
    // the installed state once the library refreshes its model list.
    const installedModels = (await readBridgeState(page))?.models ?? [];
    await setBridgeModels(page, [
      ...installedModels,
      { name: 'llama3.2', size: 2000000000, digest: 'e2e-digest-llama', details: {} },
    ]);
    await emitBridgeEvent(page, 'pull-progress', {
      name: 'llama3.2',
      status: 'success',
      completed: 1000,
      total: 1000,
    });

    await expect(page.getByText('Model pulled successfully')).toBeVisible();
    await expect(card.getByRole('button', { name: '1 model installed' })).toBeVisible();
    await expect(card.getByText('50%')).toBeHidden();
  });

  test('model pull failure reports the backend error on the card and as a toast', async ({
    page,
  }) => {
    await page.getByRole('button', { name: 'Library' }).click();
    await expect(page.getByRole('heading', { name: 'Model Manager' })).toBeVisible();

    const card = page
      .locator('div.group')
      .filter({ has: page.getByRole('heading', { name: 'deepseek-r1:7b', exact: true }) })
      .last();
    await card.getByRole('button', { name: 'Pull Model' }).click();

    const pullCall = await waitForBridgeCall(page, 'cmd_ollama_pull_model');
    expect(pullCall.args.name).toBe('deepseek-r1:7b');

    await emitBridgeEvent(page, 'pull-error', {
      name: 'deepseek-r1:7b',
      error: 'download failed: connection reset',
    });

    await expect(page.getByText('download failed: connection reset')).toBeVisible();
    await expect(card.getByText('error', { exact: true })).toBeVisible();
    // The pull stays cancellable while the errored state is on the card.
    await expect(card.getByRole('button', { name: 'Cancel' })).toBeVisible();
  });

  test('indexes a RAG project and opens a citation from the search results in the source viewer', async ({
    page,
  }) => {
    const sidebar = page.getByTestId('sidebar');

    // Add a project through the scripted folder dialog.
    await sidebar.getByRole('button', { name: 'Projects' }).click();
    await sidebar.getByRole('button', { name: 'New Project' }).click();
    await expect(page.getByRole('heading', { name: 'Add RAG Project' })).toBeVisible();
    await page.getByRole('button', { name: 'Browse' }).click();
    await expect(page.getByPlaceholder('/path/to/project')).toHaveValue('/src/demo-project');
    await expect(page.getByPlaceholder('Project Name')).toHaveValue('demo-project');
    await page.getByRole('button', { name: 'Add Project', exact: true }).click();

    const addCall = await waitForBridgeCall(page, 'cmd_rag_add_project');
    expect(addCall.args.name).toBe('demo-project');
    await expect(page.getByRole('heading', { name: 'Add RAG Project' })).toBeHidden();
    await expect(sidebar.getByText('demo-project', { exact: true })).toBeVisible();

    // Index it: the scripted index command is accepted, progress events
    // drive the card's phase readout, and the complete event flips the
    // project to its indexed terminal state.
    await sidebar.getByTitle('Index project').click();
    const indexCall = await waitForBridgeCall(page, 'cmd_rag_index_project');
    const projectId = String(indexCall.args.projectId);

    await emitBridgeEvent(page, 'rag-index-progress', {
      projectId,
      phase: 'embeddingChunks',
      current: 1,
      total: 2,
      message: 'Embedding chunks',
      retryAttempt: 0,
    });
    await expect(sidebar.getByText('Generating embeddings')).toBeVisible();

    await emitBridgeEvent(page, 'rag-index-complete', {
      projectId,
      indexedAt: '2026-12-21T10:00:00.000Z',
      fileCount: 3,
      chunkCount: 12,
      totalBytes: 2048,
      summary: {
        filesAdded: 3,
        filesModified: 0,
        filesDeleted: 0,
        filesUnchanged: 0,
        skippedReadFailed: 0,
        skippedNonUtf8: 0,
      },
    });
    await expect(sidebar.getByText('Indexed', { exact: true })).toBeVisible();
    await expect(sidebar.getByText('12 chunks')).toBeVisible();

    // Selecting the project makes it the active RAG context for new turns.
    await sidebar.getByText('demo-project', { exact: true }).click();
    await expect(page.getByRole('button', { name: 'Deselect project' })).toBeVisible();

    // Sending a message runs the RAG search: the assembled context returns
    // citations that render on the reply as source references.
    await sidebar.getByRole('button', { name: 'Chats' }).click();
    await sendMessage(page, 'How are parse errors handled?');

    const assembleCall = await waitForBridgeCall(page, 'cmd_rag_assemble_context');
    expect(assembleCall.args.query).toBe('How are parse errors handled?');
    expect(assembleCall.args.projectId).toBe(projectId);

    const chatCall = await waitForBridgeCall(page, 'cmd_ollama_chat');
    const requestId = String(chatCall.args.requestId);
    await emitStreamToken(page, requestId, 'Parse errors are recovered locally.', false);
    await emitStreamToken(page, requestId, '', true);

    await expect(page.getByText('Parse errors are recovered locally.')).toBeVisible();
    await expect(page.getByText('1 source file referenced')).toBeVisible();

    // Opening the citation mounts the source viewer for the cited range.
    await page.getByRole('button', { name: /Open .*parser\.ts \(lines 10/ }).click();
    await expect(page.getByText('export function parse')).toBeVisible();

    const chunksCall = await waitForBridgeCall(page, 'cmd_rag_get_file_chunks');
    expect(chunksCall.args.filePath).toBe('/src/demo-project/src/parser.ts');
    expect(chunksCall.args.projectId).toBe(projectId);
  });
});

test.describe('Browser-preview mode without the scripted bridge', () => {
  test('leaves the Tauri globals absent when the bridge script loads without the arming flag', async ({
    page,
  }) => {
    // The bridge script IS installed here, mirroring a page that carries the
    // init script without the flag: the script's activation gate must exit
    // before touching any global, which the absence assertions below prove.
    await installTauriBridge(page);
    await page.goto('/', { waitUntil: 'domcontentloaded', timeout: 60000 });
    await waitForAppStable(page);

    const globals = await page.evaluate(() => {
      const win = window as unknown as Record<string, unknown>;
      return {
        internals: typeof win['__TAURI_INTERNALS__'],
        bridge: typeof win['__MUSAED_E2E_BRIDGE__'],
        scriptedDb: window.localStorage.getItem('__musaed_e2e_bridge_db__'),
        scriptedKv: window.localStorage.getItem('__musaed_e2e_bridge_kv__'),
        search: window.location.search,
      };
    });
    expect(globals.internals).toBe('undefined');
    expect(globals.bridge).toBe('undefined');
    expect(globals.scriptedDb).toBeNull();
    expect(globals.scriptedKv).toBeNull();
    expect(globals.search).not.toContain(BRIDGE_FLAG_QUERY);

    // The app is functional in preview mode: the compose surface renders,
    // with the send control present but disabled because no model source
    // exists without the backend.
    await expect(page.getByPlaceholder('Ask anything...')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Send message' })).toBeVisible();
  });
});
