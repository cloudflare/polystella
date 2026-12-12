import { DEFAULT_INPUT_TOKEN_BUDGET, type ModelPrice, type TranslateBatchAttemptEvent } from "@cloudflare/polystella-core";

import type { TranslationDebugBatch, TranslationDebugTrace } from "../../contracts.js";
import { callCostUsd } from "../events.js";
import { publicTranslationFailure } from "./failures.js";

export interface TranslationDebugCollector {
  id: string;
  record(event: TranslateBatchAttemptEvent): void;
  markLastAttemptError(error: unknown): void;
  markValidationIssue(message: string, segmentIds: string[]): void;
  finish(batchCount?: number, error?: string): TranslationDebugTrace;
}

export interface TranslationDebugCollectorOptions {
  operation: TranslationDebugTrace["operation"];
  provider: TranslationDebugTrace["provider"];
  model: string;
  requestInput: Readonly<Record<string, unknown>> | null;
  maxOutputTokens: number;
  maxSegmentsPerBatch: number | null;
  sourceLocale: string;
  targetLocale: string;
  /** For each attempt's cost estimate. */
  price?: ModelPrice | undefined;
  labelSegment(id: string): string;
}

export function createTranslationDebugCollector(options: TranslationDebugCollectorOptions): TranslationDebugCollector {
  const startedAt = performance.now();
  const id = crypto.randomUUID();
  const batches: TranslationDebugBatch[] = [];
  const batchesBySegments = new Map<string, TranslationDebugBatch>();
  const validationIssues: string[] = [];

  return {
    id,
    record(event) {
      const key = event.segments.map(({ id }) => id).join("\0");
      let batch = batchesBySegments.get(key);
      if (batch === undefined) {
        batch = {
          batch: batches.length + 1,
          segmentCount: event.segments.length,
          segmentIds: event.segments.map(({ id }) => id),
          segmentLabels: event.segments.map(({ id }) => options.labelSegment(id)),
          sourceCharacters: event.sourceCharacters,
          estimatedInputTokens: event.estimatedInputTokens,
          glossaryTerms: { sent: event.glossary.sentTerms, total: event.glossary.totalTerms },
          glossaryRules: { sent: event.glossary.sentRules, total: event.glossary.totalRules },
          attempts: [],
        };
        batches.push(batch);
        batchesBySegments.set(key, batch);
      }
      const estimatedCostUsd = callCostUsd(options.price, event.providerResponse);
      batch.attempts.push({
        attempt: batch.attempts.length + 1,
        durationMs: Math.round(event.durationMs),
        systemPrompt: event.systemPrompt,
        userPrompt: event.userPrompt,
        response: event.response ?? null,
        translations: event.translations === undefined ? null : Object.fromEntries(event.translations),
        error: event.error === undefined ? null : publicTranslationFailure(event.error),
        ...(event.providerResponse === undefined ? {} : { providerResponse: { ...event.providerResponse } }),
        ...(estimatedCostUsd === undefined ? {} : { estimatedCostUsd }),
      });
    },
    markLastAttemptError(error) {
      const attempt = batches.at(-1)?.attempts.at(-1);
      if (attempt !== undefined && attempt.error === null) attempt.error = publicTranslationFailure(error);
    },
    markValidationIssue(message, segmentIds) {
      if (!validationIssues.includes(message)) validationIssues.push(message);
      const batch = batches.find((candidate) => segmentIds.some((id) => candidate.segmentIds.includes(id)));
      const attempt = batch?.attempts.at(-1);
      if (attempt !== undefined && attempt.error === null) attempt.error = message;
    },
    finish(batchCount = batches.length, error) {
      return {
        id,
        operation: options.operation,
        provider: options.provider,
        model: options.model,
        requestInput: options.requestInput === null ? null : { ...options.requestInput },
        maxOutputTokens: options.maxOutputTokens,
        inputTokenBudget: DEFAULT_INPUT_TOKEN_BUDGET,
        maxSegmentsPerBatch: options.maxSegmentsPerBatch,
        sourceLocale: options.sourceLocale,
        targetLocale: options.targetLocale,
        batchCount,
        providerCallCount: batches.reduce((total, batch) => total + batch.attempts.length, 0),
        durationMs: Math.round(performance.now() - startedAt),
        error: error ?? null,
        validationIssues,
        batches,
      };
    },
  };
}

export function contentSegmentLabel(id: string, fields: string[]): string {
  const item = /^field:(\d+):item:(\d+):([a-z][a-z0-9_]*)(?::(alt|caption))?$/.exec(id);
  if (item !== null) {
    const field = fields[Number(item[1])];
    return field === undefined ? id : `${field} (item ${Number(item[2]) + 1}, ${item[3]}${item[4] === undefined ? "" : ` ${item[4]}`})`;
  }
  const match = /^field:(\d+)(?::block:(\d+)(?::row:(\d+):cell:(\d+))?:span:(\d+))?$/.exec(id);
  if (match === null) return customBlockSegmentLabel(id, fields);
  const field = fields[Number(match[1])];
  if (field === undefined) return id;
  if (match[2] === undefined) return field;
  const cell = match[3] === undefined ? "" : `, row ${match[3]}, cell ${match[4]}`;
  return `${field} (block ${match[2]}${cell}, span ${match[5]})`;
}

/** `field:0:block:2:cards:1:title` → `body (block 2, cards 1 title)`. */
function customBlockSegmentLabel(id: string, fields: string[]): string {
  const [, fieldIndex, block, rest] = /^field:(\d+):block:(\d+):(.+)$/.exec(id) ?? [];
  const field = fieldIndex === undefined ? undefined : fields[Number(fieldIndex)];
  if (field === undefined || rest === undefined) return id;
  return `${field} (block ${block}, ${rest.replaceAll(":", " ")})`;
}

export function catalogSegmentLabel(id: string, entries: ReadonlyArray<{ key: string }>): string {
  const match = /^catalog:(\d+)$/.exec(id);
  return match === null ? id : (entries[Number(match[1])]?.key ?? id);
}
