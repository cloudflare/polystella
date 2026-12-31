import { addTokenUsage, usageFor, type TokenUsage } from "./cost.js";
import type { Deadline } from "./deadline.js";
import { isIncompleteReplyError } from "./incomplete-reply.js";
import { providerErrorInfo, type ProviderErrorInfo } from "./provider-error.js";
import type { TranslateBatchAttemptEvent } from "./translate-batch.js";
import { isOutputExhaustedError } from "./translator.js";
import type { TranslationFinding } from "./validator.js";

/** Every `TranslationFailureCode`. */
export const TRANSLATION_FAILURE_CODES = [
  /** Catalog: a placeholder, `%{name}` or numbered tag was lost, added, repeated, changed or nested differently. */
  "PLACEHOLDER_MISMATCH",
  /** Segments: inline markup was lost, repeated, reordered or emptied. */
  "MARKUP_MISMATCH",
  /** Catalog: the translation doesn't parse as a message, or its braces or plural and select branches are wrong. */
  "INVALID_MESSAGE",
  /** Catalog: the source itself is not a valid ICU message, so it was never sent. */
  "INVALID_SOURCE_MESSAGE",
  /** A preferred translation or do-not-translate term whose `warnOnly` is off was missed. */
  "GLOSSARY_MISMATCH",
  /** The translation is still the source text, a whole sentence that isn't on the do-not-translate list. */
  "UNTRANSLATED",
  /** The host's validator returned a blocking finding. */
  "BLOCKED_BY_VALIDATOR",
  /** The reply lacked a translation or held an empty one. It is discarded whole, so its other segments fail with it. */
  "INCOMPLETE_REPLY",
  /** The model ran out of output tokens on a request, and the batch had no way left to send less. */
  "OUTPUT_TOO_LONG",
  /** The prompt for this segment alone is over the prompt ceiling, so it, or its corrective resend, was not sent. */
  "SEGMENT_TOO_LARGE",
  /** The call's `deadline` passed while this segment still had work to do: a first answer, a retry or a corrective resend. */
  "DEADLINE_EXCEEDED",
  /** The provider call failed for any other reason. */
  "PROVIDER_ERROR",
] as const;

/** Why a segment or message failed, for a program to act on. New codes may be added. */
export type TranslationFailureCode = (typeof TRANSLATION_FAILURE_CODES)[number];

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
      /** The kinds of problem in `reasons`, each once. Unlike `reasons`, they never quote the text or the glossary. */
      codes: TranslationFailureCode[];
      /** Every problem still unresolved, as readable text; a provider error gives only its message's first line. */
      reasons: string[];
      /** Why the provider call that ended its work failed, when the provider's error says so. */
      providerError?: ProviderErrorInfo | undefined;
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

/** Why a segment has no usable answer, apart from the checks its translation failed. */
export interface RequestFailure {
  code: TranslationFailureCode;
  reason: string;
  providerError?: ProviderErrorInfo | undefined;
}

/** The error that ended a batch. Its reason is the message's first line, so provider response bodies and raw replies stay out. */
export function requestFailure(error: unknown, deadline: Deadline | undefined): RequestFailure {
  const message = error instanceof Error ? error.message : String(error);
  const code = isOutputExhaustedError(error)
    ? "OUTPUT_TOO_LONG"
    : isIncompleteReplyError(error)
      ? "INCOMPLETE_REPLY"
      : deadline !== undefined && error === deadline.error
        ? "DEADLINE_EXCEEDED"
        : "PROVIDER_ERROR";
  const providerError = providerErrorInfo(error);
  return { code, reason: message.split("\n", 1)[0] ?? message, ...(providerError === undefined ? {} : { providerError }) };
}
