import { describe, it, expect } from 'vitest';
import { IPC_LATENCY_BUDGETS, COMMAND_VERSIONS, getIpcLatencyBudgetCategory } from './index';

describe('Contracts: IPC Latency Budgets', () => {
  it('every command registered in COMMAND_VERSIONS has a positive budget', () => {
    const names = Object.keys(COMMAND_VERSIONS);
    expect(names.length).toBeGreaterThan(0);

    const unbudgeted = names.filter((name) => (IPC_LATENCY_BUDGETS[name] ?? 0) <= 0);
    expect(unbudgeted, `Commands missing budgets: ${unbudgeted.join(', ')}`).toEqual([]);
  });

  it('classifies every command into a budget category', () => {
    const names = Object.keys(COMMAND_VERSIONS);
    const uncategorized = names.filter((name) => getIpcLatencyBudgetCategory(name) === undefined);
    expect(uncategorized, `Uncategorized commands: ${uncategorized.join(', ')}`).toEqual([]);
  });

  it('fire-and-forget commands have the tightest budgets', () => {
    expect(IPC_LATENCY_BUDGETS.cmd_logs_append).toBeLessThanOrEqual(1000);
    expect(IPC_LATENCY_BUDGETS.cmd_trace_append).toBeLessThanOrEqual(1000);
    expect(IPC_LATENCY_BUDGETS.cmd_opener_open_url).toBeLessThanOrEqual(2000);
  });

  it('heavy RAG ops have looser budgets than status checks', () => {
    // Indexing is spawn-and-accept: its budget covers acceptance only, so it
    // sits in the lightweight-command tier — no heavier than a project
    // listing and far below the genuinely heavy context-assembly round trip.
    expect(IPC_LATENCY_BUDGETS.cmd_rag_index_project).toBeLessThanOrEqual(
      IPC_LATENCY_BUDGETS.cmd_rag_list_projects
    );
    expect(IPC_LATENCY_BUDGETS.cmd_rag_reindex_project).toBeLessThanOrEqual(
      IPC_LATENCY_BUDGETS.cmd_rag_list_projects
    );
    expect(IPC_LATENCY_BUDGETS.cmd_rag_retry_index_project).toBeLessThanOrEqual(
      IPC_LATENCY_BUDGETS.cmd_rag_list_projects
    );
    expect(IPC_LATENCY_BUDGETS.cmd_rag_assemble_context).toBeGreaterThan(
      IPC_LATENCY_BUDGETS.cmd_rag_index_project
    );
  });
});
