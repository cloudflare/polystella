import { errorDetail } from "../server/request-log.js";
import { type StoredReplay, claimReplay, freeReplay, loadReplay, saveReplay, sweepReplays } from "../server/store.js";
import { sha256 } from "../sha256.js";
import type { TranslationResult } from "./outcomes.js";
import { type TranslationRequest, TranslationRequestError } from "./request.js";
import type { Wait } from "./setup.js";
import type { TranslationServices } from "./translate.js";

/** How long after its time limit a request can still be busy with its answer. A key held longer belongs to one that crashed. */
const LOCK_MARGIN_MS = 10_000;
/** In bytes of UTF-8. D1 takes rows of up to 2 MB. */
const MAX_ANSWER_BYTES = 1_900_000;
/** Stands for an answer that was larger, or found no room. */
const NOT_KEPT = "";
const RETRY_AFTER_SECONDS = 5;

/** One request's `Idempotency-Key`. While another request has it, this one gets that request's answer or has to wait. */
export interface ReplayKey {
  /** The request that has the key. Throws when it asked for something else. */
  holder(): Promise<StoredReplay | undefined>;
  /** Takes a key that nobody has, or whose time is over. Of several requests at once, one gets it. */
  claim(ranIn: { project: string; source: string }): Promise<boolean>;
  /**
   * Keeps `result` for retries, or only that there was one when it is too large or finds no room. Like `free`, it never rejects,
   * sends its write at once and is over by the request's time limit.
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
  const wasKept = answer !== NOT_KEPT;
  const result = wasKept ? readBack(answer) : undefined;
  if (result) return result;
  if (wasKept) console.error(`Couldn't read the stored answer of request ${requestId}`);
  // Without a time to try again: a client would wait, and then pay again without anyone deciding to.
  throw new TranslationRequestError(
    "ANSWER_NOT_KEPT",
    `The first request with this Idempotency-Key, ${requestId}, finished and was paid for, but its answer ` +
      `${wasKept ? "can't be read back" : "was too large to keep, or there was no room for it"}. ` +
      "Sending this with a new key translates and pays again",
  );
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const areProblems = (value: unknown): boolean =>
  Array.isArray(value) && value.every((p) => isObject(p) && typeof p.code === "string" && typeof p.message === "string");
const isLocale = (value: unknown): boolean =>
  isObject(value) && typeof value.status === "string" && areProblems(value.warnings) && areProblems(value.errors);

/** Undefined when `answer` was damaged or changed in the database. */
function readBack(answer: string): TranslationResult | undefined {
  try {
    const result: unknown = JSON.parse(answer);
    const isWhole =
      isObject(result) &&
      typeof result.status === "string" &&
      isObject(result.usage) &&
      isObject(result.results) &&
      Object.values(result.results).every(isLocale);
    return isWhole ? (result as unknown as TranslationResult) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * What the caller sent, as one text, without anything the deployment sets. A new option must have no default in the schema, or a
 * retry sent after the update that adds it wouldn't match its first request.
 */
function written(key: string, request: object): string {
  try {
    return JSON.stringify([key, request]);
  } catch (error) {
    if (error instanceof RangeError) throw new TranslationRequestError("INVALID_CONTENT", "content is nested too deep");
    throw error;
  }
}

/** All that is stored of an `Idempotency-Key`: a hash that names it by its caller and operation, and one of the whole request. */
export interface KeyHashes {
  id: string;
  /** Holds the key too, so a leaked one can't confirm a guess of a short text. */
  fingerprint: string;
}

export async function hashKey(caller: string, operation: "translate" | "jobs", key: string, request: object): Promise<KeyHashes> {
  const [id, fingerprint] = await Promise.all([sha256(JSON.stringify([caller, operation, key])), sha256(written(key, request))]);
  return { id, fingerprint };
}

export function refuseReusedKey(): never {
  throw new TranslationRequestError(
    "IDEMPOTENCY_KEY_REUSED",
    "This Idempotency-Key was sent with another request. Send this one with a new key",
  );
}

/** `db` is the real one: `wait` ends with setup, and `save` and `free` come after it. */
export async function openReplayKey(
  { db, requestLimits, keepRunning }: Pick<TranslationServices, "db" | "requestLimits" | "keepRunning">,
  {
    key,
    account,
    request,
    requestId,
    startedAt,
    wait,
  }: { key: string; account: string; request: TranslationRequest; requestId: string; startedAt: number; wait: Wait },
): Promise<ReplayKey> {
  const { id, fingerprint } = await hashKey(account, "translate", key, request);
  const endsAt = startedAt + requestLimits.timeMs;

  function inBackground(work: Promise<unknown>, what: string): Promise<unknown> {
    const done = work.catch((error: unknown) => console.error(`Couldn't ${what} for request ${requestId}: ${errorDetail(error)}`));
    keepRunning(done);
    return done;
  }
  async function untilTimeIsUp(done: Promise<unknown>): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeIsUp = new Promise<void>((resolve) => (timer = setTimeout(resolve, Math.max(0, endsAt - Date.now()))));
    await Promise.race([done, timeIsUp]);
    clearTimeout(timer);
  }
  const giveBack = (): Promise<unknown> => db.batch([freeReplay(id, requestId), sweepReplays(Date.now())]);
  const FREE = "free the Idempotency-Key";
  async function keep(answer: string, bytes: number): Promise<void> {
    const most = requestLimits.replayBytes;
    const row = { id, requestId, answer, bytes, expiresAt: Date.now() + requestLimits.replayMs };
    if (!(await saveReplay(db, row, most, Date.now())))
      console.error(`Didn't keep the answer for request ${requestId}: all kept answers may have ${most} bytes together (replayBytes)`);
  }

  return {
    async holder() {
      const row = await wait(() => loadReplay(db, id, Date.now()));
      return row && row.fingerprint !== fingerprint ? refuseReusedKey() : row;
    },
    async claim({ project, source }) {
      const row = { id, fingerprint, requestId, project, source, expiresAt: endsAt + LOCK_MARGIN_MS };
      let written = Promise.resolve(false);
      try {
        return await wait(() => (written = claimReplay(db, row, Date.now())));
      } catch (error) {
        // Nothing will run under this claim, but the database may have written it, or still will: only then can it be undone.
        void inBackground(
          written.catch(() => true).then((mayBeOurs) => (mayBeOurs ? giveBack() : undefined)),
          FREE,
        );
        throw error;
      }
    },
    async save(result) {
      const answer = JSON.stringify(result);
      // A text never has fewer bytes than characters, so one that is far too large isn't copied to measure it.
      const bytes = answer.length > MAX_ANSWER_BYTES ? Infinity : new TextEncoder().encode(answer).length;
      const saved = inBackground(bytes > MAX_ANSWER_BYTES ? keep(NOT_KEPT, 0) : keep(answer, bytes), "keep the answer");
      // On its own, so that a full database, which refuses the save, still gets room back.
      void inBackground(db.batch([sweepReplays(Date.now())]), "delete expired answers");
      return untilTimeIsUp(saved);
    },
    free: () => untilTimeIsUp(inBackground(giveBack(), FREE)),
  };
}
