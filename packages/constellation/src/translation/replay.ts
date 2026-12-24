import { errorDetail } from "../server/request-log.js";
import type { SqlStatement } from "../server/sql.js";
import { type StoredReplay, claimReplay, freeReplay, loadReplay, saveReplay, sweepReplays } from "../server/store.js";
import { sha256 } from "../sha256.js";
import type { TranslationResult } from "./outcomes.js";
import { type TranslationRequest, TranslationRequestError } from "./request.js";
import type { TranslationServices } from "./translate.js";

/** How long after its time limit a request can still be busy with its answer. A key held longer belongs to one that crashed. */
const LOCK_MARGIN_MS = 10_000;
/** In bytes of UTF-8. D1 takes rows of up to 2 MB. */
const MAX_ANSWER_BYTES = 1_900_000;
/** Stands for an answer that was larger. */
const NOT_KEPT = "";
const RETRY_AFTER_SECONDS = 5;

/** One request's `Idempotency-Key`. While another request has it, this one gets that request's answer or has to wait. */
export interface ReplayKey {
  /** The request that has the key. Throws when it asked for something else. */
  holder(): Promise<StoredReplay | undefined>;
  /** Takes a key that nobody has, or whose time is over. Of several requests at once, one gets it. */
  claim(ranIn: { project: string; source: string }): Promise<boolean>;
  /**
   * Keeps `result` for retries, or only that there was one when it is too large. Like `free`, it never rejects, sends its write
   * at once and is over by the request's time limit.
   */
  save(result: TranslationResult): Promise<void>;
  /** Gives the key back, so that a retry runs. */
  free(): Promise<void>;
}

/** Refuses a retry while the first request still runs, until `lockedUntil` at the latest. */
export function stillRunning(lockedUntil: number): never {
  const left = Math.ceil((lockedUntil - Date.now()) / 1000);
  throw new TranslationRequestError(
    "REQUEST_IN_PROGRESS",
    "A request with this Idempotency-Key is still running. Send the same request again in a few seconds",
    { retryAfterSeconds: Math.max(1, Math.min(left, RETRY_AFTER_SECONDS)) },
  );
}

/** The result of the request that has the key. Throws while there is none, and when it can't be given again. */
export function keptResult({ answer, requestId, expiresAt }: StoredReplay): TranslationResult {
  if (answer === null) return stillRunning(expiresAt);
  const tooLarge = answer === NOT_KEPT;
  const result = tooLarge ? undefined : readBack(answer);
  if (result) return result;
  if (!tooLarge) console.error(`Couldn't read the stored answer of request ${requestId}`);
  // Without a time to try again: a client would wait, and then pay again without anyone deciding to.
  throw new TranslationRequestError(
    "ANSWER_NOT_KEPT",
    `The first request with this Idempotency-Key, ${requestId}, finished and was paid for, but its answer ` +
      `${tooLarge ? "was too large to keep" : "can't be read back"}. Sending this with a new key translates and pays again`,
  );
}

/** Undefined when `answer` was damaged or changed in the database. */
function readBack(answer: string): TranslationResult | undefined {
  try {
    const result = JSON.parse(answer) as TranslationResult | null;
    return result?.results instanceof Object ? result : undefined;
  } catch {
    return undefined;
  }
}

/**
 * What the caller sent, as one text, without anything the deployment sets. A new option must have no default in the schema, or a
 * retry sent after the update that adds it wouldn't match its first request.
 */
function written(key: string, request: TranslationRequest): string {
  try {
    return JSON.stringify([key, request]);
  } catch (error) {
    if (error instanceof RangeError) throw new TranslationRequestError("INVALID_CONTENT", "content is nested too deep");
    throw error;
  }
}

/** Only hashes of `key` are stored. The fingerprint holds it too, so a leaked one can't confirm a guess of a short text. */
export async function openReplayKey(
  { db, requestLimits, keepRunning }: Pick<TranslationServices, "db" | "requestLimits" | "keepRunning">,
  {
    key,
    account,
    request,
    requestId,
    startedAt,
  }: { key: string; account: string; request: TranslationRequest; requestId: string; startedAt: number },
): Promise<ReplayKey> {
  const [id, fingerprint] = await Promise.all([sha256(JSON.stringify([account, "translate", key])), sha256(written(key, request))]);
  const endsAt = startedAt + requestLimits.timeMs;

  async function write(statement: SqlStatement, what: string): Promise<void> {
    const done = db
      .batch([statement, sweepReplays(Date.now())])
      .catch((error: unknown) => console.error(`Couldn't ${what} for request ${requestId}: ${errorDetail(error)}`));
    keepRunning(done);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeIsUp = new Promise<void>((resolve) => (timer = setTimeout(resolve, Math.max(0, endsAt - Date.now()))));
    await Promise.race([done, timeIsUp]);
    clearTimeout(timer);
  }
  const free = (): Promise<void> => write(freeReplay(id, requestId), "free the Idempotency-Key");

  return {
    async holder() {
      const row = await loadReplay(db, id, Date.now());
      if (row && row.fingerprint !== fingerprint)
        throw new TranslationRequestError(
          "IDEMPOTENCY_KEY_REUSED",
          "This Idempotency-Key was sent with another request. Send this one with a new key",
        );
      return row;
    },
    async claim({ project, source }) {
      const row = { id, fingerprint, requestId, project, source, expiresAt: endsAt + LOCK_MARGIN_MS };
      try {
        return await claimReplay(db, row, Date.now());
      } catch (error) {
        // The database may have written it all the same, and nothing will run under this claim.
        void free();
        throw error;
      }
    },
    async save(result) {
      const answer = JSON.stringify(result);
      // A text never has fewer bytes than characters, so one that is far too large isn't copied to measure it.
      const tooLarge = answer.length > MAX_ANSWER_BYTES || new TextEncoder().encode(answer).length > MAX_ANSWER_BYTES;
      return write(saveReplay(id, requestId, tooLarge ? NOT_KEPT : answer, Date.now() + requestLimits.replayMs), "keep the answer");
    },
    free,
  };
}
