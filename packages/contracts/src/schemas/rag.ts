import { z } from 'zod';

// RAG related schemas (types are defined in types/rag.ts)
export const ProjectStatusSchema = z.enum(['idle', 'indexing', 'ready', 'error', 'cancelled']);
export const IndexPhaseSchema = z.enum([
  'discoveringFiles',
  'diffingFiles',
  'deletingStale',
  'readingFiles',
  'chunkingFiles',
  'embeddingChunks',
  'storingChunks',
  'completed',
  'failed',
  'cancelled',
]);
export const RagProjectSchema = z.object({
  id: z.string(),
  name: z.string(),
  path: z.string(),
  embeddingModel: z.string(),
  ignorePatterns: z.array(z.string()),
  createdAt: z.string(),
  updatedAt: z.string(),
  indexedAt: z.string().nullable(),
  fileCount: z.number(),
  chunkCount: z.number(),
  totalBytes: z.number(),
  status: ProjectStatusSchema,
  // Frontend-derived (the Rust `RagProject` DB row has no such columns):
  // populated by `rag-store` / `deriveProjectStatus` from indexing progress
  // events. Never present on backend payloads.
  retryAttempts: z.number().optional().default(0),
  lastError: z.string().nullable().optional(),
});
export const IndexProgressSchema = z.object({
  projectId: z.string(),
  phase: IndexPhaseSchema,
  current: z.number(),
  total: z.number(),
  message: z.string(),
  // Explicit retry signal: 0 = a fresh run, >0 = the attempt number of the
  // retry that emitted this event. Always set by the backend; optional with
  // a default here so progress events emitted by an older backend (before
  // the field existed) still parse and read as fresh runs.
  retryAttempt: z.number().optional().default(0),
});
export const SearchResultSchema = z.object({
  chunkId: z.number(),
  content: z.string(),
  chunkType: z.string(),
  language: z.string().nullable(),
  startLine: z.number(),
  endLine: z.number(),
  filePath: z.string(),
  score: z.number(),
  metadata: z.record(z.string(), z.unknown()),
});
export const ChunkRecordSchema = z.object({
  id: z.number(),
  chunkIndex: z.number(),
  content: z.string(),
  chunkType: z.string(),
  language: z.string().nullable(),
  startLine: z.number(),
  endLine: z.number(),
  metadata: z.record(z.string(), z.unknown()),
});
export const FileRecordSchema = z.object({
  id: z.number().nullable(),
  projectId: z.string(),
  relativePath: z.string(),
  fileHash: z.string(),
  fileSize: z.number(),
  modifiedAt: z.string(),
  chunkCount: z.number(),
});
export const IndexSummarySchema = z.object({
  filesAdded: z.number(),
  filesModified: z.number(),
  filesDeleted: z.number(),
  filesUnchanged: z.number(),
  skippedReadFailed: z.number(),
  skippedNonUtf8: z.number(),
});
export const IndexCompleteSchema = z.object({
  projectId: z.string(),
  indexedAt: z.string(),
  fileCount: z.number(),
  chunkCount: z.number(),
  totalBytes: z.number(),
  summary: IndexSummarySchema,
});
export const IndexErrorSchema = z.object({
  projectId: z.string(),
  message: z.string(),
});
export const CitationSchema = z.object({
  filePath: z.string(),
  startLine: z.number(),
  endLine: z.number(),
  language: z.string().nullable(),
});
export const AssembledContextSchema = z.object({
  assembledContext: z.string(),
  citations: z.array(CitationSchema),
  tokenCount: z.number(),
});
