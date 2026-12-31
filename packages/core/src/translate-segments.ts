import { applicableBySegment } from "./applicable-glossary.js";
import { DEFAULT_MAX_PROMPT_TOKENS, estimatePromptTokens, packGroupsIntoBatches } from "./batch.js";
import { withCheckpoints, type CheckpointOptions, type Checkpoints } from "./checkpoint.js";
import type { TokenUsage } from "./cost.js";
import { formatCorrections, type TranslationCorrection } from "./corrections.js";
import { isDeadlineExceededError, type Deadline } from "./deadline.js";
import { checkGlossaryOutput, prose, type GlossaryProblems } from "./glossary-check.js";
import { INLINE_MARKUP_PROMPT_RULE, maskInlineMarkup, restoreInlineMarkup, type MaskedText } from "./inline-markup.js";
import type { Logger } from "./logger.js";
import {
  createAttemptLedger,
  requestFailure,
  type RequestFailure,
  type TranslationFailureCode,
  type TranslationOutcome,
} from "./outcomes.js";
import { createAttemptBudget, type AttemptBudget } from "./output-exhaustion.js";
import { runWithConcurrency } from "./pool.js";
import { assertUniqueSegmentIds, type Segment } from "./segment.js";
import { buildBatchPromptFor, splitToPromptCeiling, translateBatchPerRequest, type TranslateBatchOptions } from "./translate-batch.js";
import { isPermanentProviderError } from "./translator.js";
import { createUntranslatedCheck, UNTRANSLATED_REASON } from "./untranslated-check.js";
import { blockingProblems, runTranslationValidator, type TranslationFinding, type TranslationValidator } from "./validator.js";

/** Options for grouping a document's segments into provider requests. */
export interface TranslateSegmentsOptions extends TranslateBatchOptions, CheckpointOptions {
  /** Ordered partition of `segments`; groups are batching hints, not new content. */
  groups?: Segment[][];
  /**
   * For `segments` that are one part of a longer text, such as one batch of it: the whole groups they belong to. Each segment's
   * glossary is then chosen from its whole group, as when the text is translated in one call. Default `groups`.
   */
  glossaryContext?: Segment[][] | undefined;
  inputTokenBudget?: number;
  /**
   * Ceiling for one whole prompt: instructions, matched glossary, document context, caller instructions and segments.
   * A batch over it is split in half until it fits; default `DEFAULT_MAX_PROMPT_TOKENS`.
   */
  maxPromptTokens?: number | undefined;
  logger?: Logger;
  sourcePath?: string;
  /**
   * Batches sent at once; default 1. Raise it only where nothing else runs requests in parallel:
   * the Astro build already translates several files at once. Checkpoints need 1.
   */
  concurrency?: number;
  /**
   * Host check run over each model pass's translations that passed Core's own checks. A blocking finding
   * fails the segment and resends it with the finding as the correction while its batch's budget lasts.
   */
  validator?: TranslationValidator | undefined;
  /**
   * Report failed segments in `outcomes` instead of throwing. A segment still failing when its batch's budget is spent,
   * or whose batch's provider call still fails, is left out of `translations`, and so is one over `maxPromptTokens` on its
   * own, which is not sent. Cancellation, `PermanentProviderError` and a validator that throws still throw.
   */
  partialResults?: boolean | undefined;
  /**
   * When to stop, in epoch milliseconds like `Date.now()`; several calls can share one. No provider call starts after it
   * and running ones are cancelled. Finished translations are kept and unfinished segments fail with `DEADLINE_EXCEEDED`,
   * or without `partialResults` the call throws. Checks still run on replies that came in time, `validator` included,
   * which gets only `signal`: a slow validator holds the call past the deadline.
   */
  deadline?: number | undefined;
}

/** Translation map and number of provider batches used. */
export interface TranslateSegmentsResult {
  translations: Map<string, string>;
  batchCount: number;
  /**
   * Each segment's outcome, by segment id. A kept translation's glossary warnings (entries with `warnOnly`, or whose
   * miss can't be judged for sure) are also sent to `logger.warn`.
   */
  outcomes?: Map<string, TranslationOutcome> | undefined;
  /** Token usage per model id, summed over every provider call. */
  usage?: Map<string, TokenUsage> | undefined;
}

/** One provider request and the budget of the batch it came from, which its retries and resends share. */
interface PlannedRequest {
  batch: Segment[];
  budget: AttemptBudget;
}

/** A problem one segment still has after its last check; the code picks the error a call without partial results throws. */
interface SegmentProblem {
  code: Extract<TranslationFailureCode, "MARKUP_MISMATCH" | "GLOSSARY_MISMATCH" | "UNTRANSLATED" | "BLOCKED_BY_VALIDATOR">;
  correction: TranslationCorrection;
}

export async function translateSegments({
  deadline,
  onCheckpoint,
  continueFrom,
  countLostAnswer,
  ...options
}: TranslateSegmentsOptions): Promise<TranslateSegmentsResult> {
  if ((onCheckpoint !== undefined || continueFrom !== undefined) && (options.concurrency ?? 1) > 1) {
    throw new Error("[polystella] checkpoints need the batches one after another: leave concurrency at 1");
  }
  const input = [
    options.segments.map(({ id, text, markup, context, headingPath }) => [id, text, markup, context, headingPath]),
    options.groups?.map((group) => group.length),
  ];
  return withCheckpoints({ onCheckpoint, continueFrom, countLostAnswer, deadline }, options, input, (hooks, running, checkpoints) =>
    translateSegmentsUntil(running, { ...options, ...hooks }, checkpoints),
  );
}

async function translateSegmentsUntil(
  deadline: Deadline | undefined,
  options: Omit<TranslateSegmentsOptions, "deadline" | keyof CheckpointOptions>,
  checkpoints: Checkpoints | undefined,
): Promise<TranslateSegmentsResult> {
  const {
    segments,
    groups,
    glossaryContext,
    documentContext,
    inputTokenBudget,
    maxPromptTokens = DEFAULT_MAX_PROMPT_TOKENS,
    logger,
    sourcePath,
    signal,
    concurrency = 1,
    validator,
    promptInstruction,
    partialResults = false,
    onBatchAttempt,
    ...rest
  } = options;
  const ledger = createAttemptLedger();
  const observeAttempt = ledger.observe(onBatchAttempt);
  const empty = (): TranslateSegmentsResult => ({ translations: new Map(), batchCount: 0, outcomes: new Map(), usage: ledger.usage });

  signal?.throwIfAborted();
  assertUniqueSegmentIds(segments.map((segment) => segment.id));
  if (groups !== undefined) {
    const groupedSegments = groups.flat();
    if (groupedSegments.length !== segments.length || groupedSegments.some((segment, index) => segment !== segments[index])) {
      throw new Error("[polystella] translateSegments grouping invariant violated: flat(groups) must equal segments");
    }
  }
  if (glossaryContext !== undefined) {
    const contextIds = glossaryContext.flat().map(({ id }) => id);
    assertUniqueSegmentIds(contextIds);
    const known = new Set(contextIds);
    if (segments.some(({ id }) => !known.has(id))) {
      throw new Error("[polystella] translateSegments: every segment must be in one of the sections in glossaryContext");
    }
  }
  if (segments.length === 0) return empty();

  const masks = new Map<string, MaskedText>();
  const toSend = (segment: Segment, keptMasks?: Map<string, MaskedText>): Segment => {
    const masked = segment.markup === undefined ? null : maskInlineMarkup(segment.text, segment.markup);
    if (masked === null) return segment;
    keptMasks?.set(segment.id, masked);
    const { markup: _sentMasked, ...sent } = segment;
    return { ...sent, text: masked.text };
  };
  const groupsToUse = (groups ?? [segments]).map((group) => group.map((segment) => toSend(segment, masks)));
  const packOptions = {
    ...(inputTokenBudget !== undefined ? { inputTokenBudget } : {}),
    ...(logger !== undefined ? { logger } : {}),
    ...(sourcePath !== undefined ? { sourcePath } : {}),
  };
  const batches = packGroupsIntoBatches(groupsToUse, packOptions);
  if (batches.length === 0) return empty();
  // Chosen once per group (each segment alone without groups), so a group split across requests keeps it in each.
  const applicable = applicableBySegment(
    rest.glossary,
    glossaryContext?.map((group) => group.map((segment) => toSend(segment))) ??
      (groups === undefined ? groupsToUse.flat().map((segment) => [segment]) : groupsToUse),
    {
      matchInflections: rest.matchInflections,
      sourceLocale: rest.sourceLocale,
      inflectionRules: rest.inflectionRules,
      documentContext,
    },
  );

  /** Instructions for exactly this request: the markup rule only when it has placeholders, and only its own corrections. */
  const instructionFor = (batch: Segment[], corrections: readonly TranslationCorrection[]): string | undefined => {
    const ids = new Set(batch.map(({ id }) => id));
    return joinInstructions(
      promptInstruction,
      batch.some(({ id }) => masks.has(id)) ? INLINE_MARKUP_PROMPT_RULE : undefined,
      formatCorrections(corrections.filter(({ id }) => ids.has(id))),
    );
  };
  const translations = new Map<string, string>();
  // With partialResults: why each segment whose batch's provider call still failed, or that is too large to send, has no translation.
  const requestFailures = new Map<string, RequestFailure>();
  let batchCount = 0;
  const runRequest = async (
    { batch, budget }: PlannedRequest,
    corrections: readonly TranslationCorrection[],
    requestSignal: AbortSignal | undefined,
  ): Promise<void> => {
    signal?.throwIfAborted();
    // A resend split to fit the prompt ceiling can find its batch's budget spent; its segments keep their problems.
    if (budget.used >= budget.total) return;
    try {
      deadline?.throwIfPassed();
      requestSignal?.throwIfAborted();
      batchCount += 1;
      await translateBatchPerRequest(
        {
          ...rest,
          segments: batch,
          onBatchAttempt: observeAttempt,
          ...(documentContext !== undefined ? { documentContext } : {}),
          ...(requestSignal !== undefined ? { signal: requestSignal } : {}),
        },
        {
          // A smaller request after output exhaustion gets the instructions its own segments need, and its prompt only shrinks.
          instructionFor: (sent) => instructionFor(sent, corrections),
          applicable,
          budget,
          checkpoints,
          onReply: (reply) => {
            for (const [id, text] of reply) translations.set(id, text);
          },
        },
      );
    } catch (error) {
      // Aborted by the caller or by a parallel batch that ended the call; the deadline alone only fails this batch.
      const stopped = signal?.aborted === true || (requestSignal?.aborted === true && !isDeadlineExceededError(requestSignal.reason));
      if (!partialResults || stopped || isPermanentProviderError(error)) throw error;
      const failure = requestFailure(error, deadline);
      for (const { id } of batch) if (!translations.has(id)) requestFailures.set(id, failure);
    }
  };
  // Sized from the exact prompt each request sends, so a split half is measured with its own instructions.
  const fitPromptCeiling = (batch: Segment[], corrections: readonly TranslationCorrection[]): Segment[][] =>
    splitToPromptCeiling(
      batch,
      maxPromptTokens,
      (segments) => {
        const promptInstruction = instructionFor(segments, corrections);
        return estimatePromptTokens(buildBatchPromptFor({ ...rest, segments, documentContext, promptInstruction }, applicable));
      },
      ({ id }, tokens) => {
        const error = new PromptTooLargeError(id, tokens, maxPromptTokens, options);
        if (!partialResults) throw error;
        requestFailures.set(id, { code: "SEGMENT_TOO_LARGE", reason: error.message });
      },
    );
  const runRequests = async (requests: PlannedRequest[], corrections: readonly TranslationCorrection[]): Promise<void> => {
    const callSignal = deadline?.signal ?? signal;
    if (concurrency <= 1) {
      for (const request of requests) await runRequest(request, corrections, callSignal);
      return;
    }
    // The first failure that ends the call cancels batches still in flight instead of paying for answers nobody reads.
    const failed = new AbortController();
    const batchSignal = callSignal === undefined ? failed.signal : AbortSignal.any([callSignal, failed.signal]);
    await runWithConcurrency(requests, concurrency, async (request) => {
      try {
        await runRequest(request, corrections, batchSignal);
      } catch (error) {
        if (!failed.signal.aborted) failed.abort(error);
        throw error;
      }
    });
  };

  /** Runs the host validator over `candidates`' translations; corrections quote the model's masked answers. */
  const validate = async (candidates: Segment[], answers: ReadonlyMap<string, string>) => {
    const checked = candidates.flatMap((segment) => {
      const translation = translations.get(segment.id);
      return translation === undefined ? [] : [{ segment, translation }];
    });
    if (validator === undefined || checked.length === 0) return { findings: [], corrections: [] };
    const found = await runTranslationValidator(validator, {
      translations: checked,
      sourceLocale: rest.sourceLocale,
      targetLocale: rest.targetLocale,
      signal,
    });
    const corrections = [...blockingProblems(found)].map(([id, problems]) => ({ id, translation: answers.get(id) ?? "", problems }));
    return { findings: found, corrections };
  };
  // The glossary is checked against the text as sent and answered, before markup is restored.
  const sent = groupsToUse.flat();
  const checkOptions = {
    sourceLocale: rest.sourceLocale,
    targetLocale: rest.targetLocale,
    matchInflections: rest.matchInflections,
    inflectionRules: rest.inflectionRules,
  };
  const isUntranslated = createUntranslatedCheck(rest.glossary, checkOptions);

  const glossaryProblems = new Map<string, GlossaryProblems>();
  const problems = new Map<string, SegmentProblem[]>();
  const findingsById = new Map<string, TranslationFinding[]>();
  let requests = batches
    .flatMap((batch) => fitPromptCeiling(batch, []))
    .map((batch): PlannedRequest => ({
      batch,
      budget: createAttemptBudget(rest.maxRetries, rest.translator, rest.fallbackTranslators, deadline),
    }));
  const budgetOf = new Map(requests.flatMap(({ batch, budget }) => batch.map(({ id }): [string, AttemptBudget] => [id, budget])));
  let corrections: TranslationCorrection[] = [];
  let resent = false;
  // Each pass resends only the segments whose markup or glossary terms came back wrong, that came back untranslated, or
  // that a blocking finding names, with what was wrong, while their batch's budget has a call left. It is never reset.
  for (;;) {
    const passIds = new Set(requests.flatMap(({ batch }) => batch.map(({ id }) => id)));
    for (const id of passIds) translations.delete(id);
    await runRequests(requests, corrections);
    const answered = sent.filter(({ id }) => passIds.has(id) && translations.has(id));
    const answeredIds = new Set(answered.map(({ id }) => id));
    const answers = new Map(translations);
    for (const id of answeredIds) {
      glossaryProblems.delete(id);
      problems.delete(id);
    }
    const recheck = checkGlossaryOutput(rest.glossary, answered, translations, checkOptions);
    for (const [id, found] of recheck) glossaryProblems.set(id, found);
    const rejections = glossaryRejections(recheck, answers);
    const untranslated = answered.flatMap(({ id, text }): TranslationCorrection[] => {
      const translation = answers.get(id) ?? "";
      return isUntranslated(text, translation) ? [{ id, translation, problems: [UNTRANSLATED_REASON] }] : [];
    });
    const markup = restoreMasked(translations, new Map([...masks].filter(([id]) => answeredIds.has(id))));
    const coreFailed = new Set([...markup, ...rejections, ...untranslated].map(({ id }) => id));
    const checked = await validate(
      segments.filter(({ id }) => answeredIds.has(id) && !coreFailed.has(id)),
      answers,
    );
    for (const id of answeredIds) findingsById.delete(id);
    for (const finding of checked.findings) findingsById.set(finding.id, [...(findingsById.get(finding.id) ?? []), finding]);
    const add = (code: SegmentProblem["code"], list: TranslationCorrection[]) => {
      for (const correction of list) problems.set(correction.id, [...(problems.get(correction.id) ?? []), { code, correction }]);
    };
    add("GLOSSARY_MISMATCH", rejections);
    add("MARKUP_MISMATCH", markup);
    add("UNTRANSLATED", untranslated);
    add("BLOCKED_BY_VALIDATOR", checked.corrections);
    corrections = mergeCorrections(rejections, markup, untranslated, checked.corrections);
    const toResend = sent.filter(({ id }) => {
      const budget = budgetOf.get(id);
      return answeredIds.has(id) && problems.has(id) && budget !== undefined && budget.used < budget.total;
    });
    if (toResend.length === 0) break;
    resent = true;
    const byBudget = new Map<AttemptBudget, Segment[]>();
    for (const segment of toResend) {
      const budget = budgetOf.get(segment.id);
      if (budget !== undefined) byBudget.set(budget, [...(byBudget.get(budget) ?? []), segment]);
    }
    requests = [...byBudget].flatMap(([budget, group]) =>
      packGroupsIntoBatches([group], packOptions)
        .flatMap((batch) => fitPromptCeiling(batch, corrections))
        .map((batch): PlannedRequest => ({ batch, budget })),
    );
  }

  const isAccepted = (id: string) => translations.has(id) && !problems.has(id) && !requestFailures.has(id);
  const kept = new Map([...translations].filter(([id]) => isAccepted(id)));
  if (!partialResults && problems.size > 0) {
    const withCode = (wanted: SegmentProblem["code"]) =>
      sent.flatMap(({ id }) => (problems.get(id) ?? []).filter(({ code }) => code === wanted).map(({ correction }) => correction));
    // Every segment still failing is listed, so a caller keeping the rest never leaves one out unreported.
    const stillFailed = mergeCorrections(withCode("MARKUP_MISMATCH"), withCode("GLOSSARY_MISMATCH"), withCode("UNTRANSLATED"));
    if (withCode("MARKUP_MISMATCH").length > 0) throw new InlineMarkupError(stillFailed);
    if (withCode("GLOSSARY_MISMATCH").length > 0) throw new GlossaryMismatchError(stillFailed);
    if (stillFailed.length > 0) throw new UntranslatedError(stillFailed, sent.find(({ id }) => id === stillFailed[0]?.id)?.text ?? "");
    const blocked = withCode("BLOCKED_BY_VALIDATOR");
    const [first] = blocked;
    throw new Error(
      `[polystella] translation validator blocked ${blocked.length} segment(s)${resent ? " after a resend" : ""}${first === undefined ? "" : `, first "${first.id}": ${first.problems.join("; ")}`}`,
    );
  }

  for (const [id, { warn: found }] of glossaryProblems) {
    if (found.length === 0 || !isAccepted(id)) continue;
    logger?.warn(
      `[polystella] ${sourcePath ?? "translation"} → ${rest.targetLocale}: segment "${id}" kept with glossary warnings: ${found.join("; ")}`,
    );
  }
  const outcomes = new Map<string, TranslationOutcome>();
  for (const { id } of segments) {
    const warn = glossaryProblems.get(id)?.warn ?? [];
    const found = findingsById.get(id);
    const details = {
      attempts: ledger.attempts.get(id) ?? 0,
      ...(warn.length > 0 ? { warnings: warn } : {}),
      ...(found === undefined ? {} : { findings: found }),
    };
    const translation = kept.get(id);
    if (translation !== undefined) {
      outcomes.set(id, { status: "translated", translation, modelId: ledger.repliedBy.get(id) ?? rest.translator.modelId, ...details });
      continue;
    }
    const unresolved = problems.get(id) ?? [];
    const failure = requestFailures.get(id);
    const codes = new Set([...unresolved.map(({ code }) => code), ...(failure === undefined ? [] : [failure.code])]);
    const reasons = [...unresolved.flatMap(({ correction }) => correction.problems), ...(failure === undefined ? [] : [failure.reason])];
    const modelId = ledger.lastModel.get(id);
    outcomes.set(id, {
      status: "failed",
      codes: [...codes],
      reasons,
      ...(failure?.providerError === undefined ? {} : { providerError: failure.providerError }),
      ...(modelId === undefined ? {} : { modelId }),
      ...details,
    });
  }
  return { translations: kept, batchCount, outcomes, usage: ledger.usage };
}

/** One segment's prompt is over `maxPromptTokens` on its own, so splitting can't help. */
export class PromptTooLargeError extends Error {
  constructor(
    readonly segmentId: string,
    readonly estimatedTokens: number,
    readonly maxPromptTokens: number,
    /** The call's own texts: the message names those that were set, never their content. */
    { documentContext, callerInstructions }: Pick<TranslateBatchOptions, "documentContext" | "callerInstructions"> = {},
  ) {
    const set = `${documentContext?.trim() ? "the document context, " : ""}${callerInstructions?.trim() ? "the caller instructions, " : ""}`;
    super(
      `[polystella] prompt for segment "${segmentId}" is about ${estimatedTokens} tokens, over maxPromptTokens (${maxPromptTokens}). Shorten the glossary's style rules and notes, ${set}the context or the text, or raise maxPromptTokens.`,
    );
    this.name = "PromptTooLargeError";
  }
}

/**
 * A translation still lost, duplicated or reordered the placeholders standing for its inline markup when its batch had
 * no calls left. Pass `partialResults` to get the segments that passed, and each failure as an outcome, instead.
 */
export class InlineMarkupError extends Error {
  constructor(readonly corrections: readonly TranslationCorrection[]) {
    const [first] = corrections;
    super(
      `[polystella] model changed inline markup in ${corrections.length} segment(s)${first === undefined ? "" : `, first "${first.id}": ${first.problems.join("; ")}`}`,
    );
    this.name = "InlineMarkupError";
  }
}

/**
 * A translation still missed glossary entries whose `warnOnly` is off when its batch had no calls left.
 * It extends `InlineMarkupError` so one check handles both failures.
 */
class GlossaryMismatchError extends InlineMarkupError {
  constructor(corrections: readonly TranslationCorrection[]) {
    super(corrections);
    const [first] = corrections;
    this.message = `[polystella] translation missed glossary entries in ${corrections.length} segment(s)${first === undefined ? "" : `, first "${first.id}": ${first.problems.join("; ")}`}`;
    this.name = "GlossaryMismatchError";
  }
}

const MAX_QUOTED_CHARACTERS = 80;

/** A translation was still the source text when its batch had no calls left. It extends `InlineMarkupError` for the same reason. */
class UntranslatedError extends InlineMarkupError {
  constructor(corrections: readonly TranslationCorrection[], firstSource: string) {
    super(corrections);
    const [first] = corrections;
    // Quoted, because an id such as `body:12` doesn't tell a person which words to put on the list.
    const words = [...prose(firstSource).trim()];
    const quoted = words.length > MAX_QUOTED_CHARACTERS ? `${words.slice(0, MAX_QUOTED_CHARACTERS).join("")}…` : words.join("");
    this.message = `[polystella] model returned the source text in ${corrections.length} segment(s)${first === undefined ? "" : `, first "${first.id}" ("${quoted}"): ${first.problems.join("; ")}`}`;
    this.name = "UntranslatedError";
  }
}

function glossaryRejections(
  problems: ReadonlyMap<string, GlossaryProblems>,
  translations: ReadonlyMap<string, string>,
): TranslationCorrection[] {
  return [...problems]
    .filter(([, { reject }]) => reject.length > 0)
    .map(([id, { reject }]) => ({ id, translation: translations.get(id) ?? "", problems: reject }));
}

/** One correction per segment, with every problem it had. */
function mergeCorrections(...lists: TranslationCorrection[][]): TranslationCorrection[] {
  const byId = new Map<string, TranslationCorrection>();
  for (const correction of lists.flat()) {
    const earlier = byId.get(correction.id);
    byId.set(correction.id, earlier === undefined ? correction : { ...earlier, problems: [...earlier.problems, ...correction.problems] });
  }
  return [...byId.values()];
}

/** Restores markup in place and returns the segments that failed, leaving their masked answers. */
function restoreMasked(translations: Map<string, string>, masks: ReadonlyMap<string, MaskedText>): TranslationCorrection[] {
  const corrections: TranslationCorrection[] = [];
  for (const [id, masked] of masks) {
    const translation = translations.get(id);
    if (translation === undefined) continue;
    const restored = restoreInlineMarkup(translation, masked);
    if (restored.problems === undefined) translations.set(id, restored.text);
    else corrections.push({ id, translation, problems: restored.problems });
  }
  return corrections;
}

function joinInstructions(...parts: Array<string | undefined>): string | undefined {
  const present = parts.filter((part): part is string => part !== undefined && part.length > 0);
  return present.length === 0 ? undefined : present.join("\n\n");
}
