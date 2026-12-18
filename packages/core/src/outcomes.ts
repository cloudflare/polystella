import { addTokenUsage, usageFor, type TokenUsage } from "./cost.js";
import type { TranslateBatchAttemptEvent } from "./translate-batch.js";
import type { TranslationFinding } from "./validator.js";

/**
 * What happened to one segment, or on the catalog path one message. `attempts` counts the provider calls that carried
 * it: the first, retries, smaller requests after output exhaustion and corrective resends.
 */
export type TranslationOutcome =
  | {
      status: "translated";
      translation: string;
      /** The model whose reply was kept. */
      modelId: string;
      attempts: number;
      /** Glossary entries with `warnOnly` that the kept translation lacks. */
      warnings?: string[] | undefined;
      /** The host validator's findings from its last check of this translation. */
      findings?: TranslationFinding[] | undefined;
    }
  | {
      status: "failed";
      /** Every problem still unresolved, as readable text; a provider error gives only its message's first line. */
      reasons: string[];
      /** The model of its last call, absent when it was never sent. */
      modelId?: string | undefined;
      attempts: number;
      warnings?: string[] | undefined;
      findings?: TranslationFinding[] | undefined;
    };

/** Provider calls per segment id, the model each id's reply last came from, and usage per model, from attempt events. */
export interface AttemptLedger {
  readonly attempts: Map<string, number>;
  readonly lastModel: Map<string, string>;
  readonly repliedBy: Map<string, string>;
  readonly usage: Map<string, TokenUsage>;
  /** An `onBatchAttempt` that records each attempt, then calls `forward`. */
  observe(forward: ((event: TranslateBatchAttemptEvent) => void) | undefined): (event: TranslateBatchAttemptEvent) => void;
}

export function createAttemptLedger(): AttemptLedger {
  const ledger: AttemptLedger = {
    attempts: new Map(),
    lastModel: new Map(),
    repliedBy: new Map(),
    usage: new Map(),
    observe: (forward) => (event) => {
      addTokenUsage(usageFor(ledger.usage, event.modelId), event.providerResponse);
      for (const { id } of event.segments) {
        ledger.attempts.set(id, (ledger.attempts.get(id) ?? 0) + 1);
        ledger.lastModel.set(id, event.modelId);
        if (event.translations?.has(id) === true) ledger.repliedBy.set(id, event.modelId);
      }
      forward?.(event);
    },
  };
  return ledger;
}

/** An error as an outcome reason: the first line of its message, so provider response bodies and raw replies stay out. */
export function failureReason(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.split("\n", 1)[0] ?? message;
}
