import { type z } from 'zod';
import {
  type ProjectStatusSchema,
  type IndexPhaseSchema,
  type RagProjectSchema,
  type IndexProgressSchema,
  type SearchResultSchema,
  type ChunkRecordSchema,
  type FileRecordSchema,
  type IndexCompleteSchema,
  type IndexSummarySchema,
  type IndexErrorSchema,
  type AssembledContextSchema,
} from '../schemas/rag';

export type ProjectStatus = z.infer<typeof ProjectStatusSchema>;
export type IndexPhase = z.infer<typeof IndexPhaseSchema>;
export type RagProject = z.infer<typeof RagProjectSchema>;
export type IndexProgress = z.infer<typeof IndexProgressSchema>;
export type SearchResult = z.infer<typeof SearchResultSchema>;
export type ChunkRecord = z.infer<typeof ChunkRecordSchema>;
export type FileRecord = z.infer<typeof FileRecordSchema>;
export type IndexComplete = z.infer<typeof IndexCompleteSchema>;
export type IndexSummary = z.infer<typeof IndexSummarySchema>;
export type IndexError = z.infer<typeof IndexErrorSchema>;
export type AssembledContext = z.infer<typeof AssembledContextSchema>;
