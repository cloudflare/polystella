import type { TranslationOutcome } from "@cloudflare/polystella-core";
import { canonicalLocale } from "../server/parse.js";
import type { JobFiles } from "../server/ports.js";
import type { SqlDatabase, SqlRow, SqlStatement, SqlValue } from "../server/sql.js";
import { sha256 } from "../sha256.js";
import type { SourceText } from "../translation/content.js";
import { type KeyHashes, refuseReusedKey } from "../translation/replay.js";
import { TranslationRequestError } from "../translation/request.js";
import type { Job, JobErrorCount, JobLocaleStatus, JobProblem, JobResult, JobStatus, JobSummary } from "./contract.js";
import {
  type JobInput,
  UnreadableJobFile,
  inputPath,
  jobFolder,
  jobInputSchema,
  localePath,
  progressSchema,
  readJobFile,
  resultFileSchema,
  segmentsFingerprint,
} from "./files.js";
import type { JobLimits } from "./limits.js";

/**
 * Background jobs in the database, and their texts in files. A file is always written before the row that names it, so a crash in
 * between leaves a file nobody reads, which goes with its job's folder. After an error, which doesn't tell whether the write
 * arrived, every function can be called again with the same arguments. `now` is the caller's clock, in milliseconds.
 */
export interface JobStorage {
  db: SqlDatabase;
  files: JobFiles;
}

/**
 * How long a job's input may wait for its job before it counts as abandoned.
 * shortcut: the file of an upload that takes longer, and whose process then stops, stays. Keep its row if uploads can ever be that slow.
 */
const UPLOAD_MS = 24 * 3_600_000;

const iso = (time: number): string => new Date(time).toISOString();
const text = (value: SqlValue | undefined): string => String(value ?? "");
const textOrNone = (value: SqlValue | undefined): string | undefined => (typeof value === "string" ? value : undefined);
const json = <T>(value: SqlValue | undefined): T => JSON.parse(text(value)) as T;

export interface JobSubmission {
  /** The person's email or `serviceAccountRef(id)`. Changing a key doesn't change it. */
  owner: string;
  /** The id of the credential that was used; null for a person. */
  credential: string | null;
  /** From `hashKey(owner, "jobs", …)`, when the request had an `Idempotency-Key`. Hash all that the caller chose, `contentMs` too. */
  key?: KeyHashes | undefined;
  /** Its `request` comes from `parseTranslationRequest`. */
  input: JobInput;
  /** What the content was split into. */
  texts: readonly Pick<SourceText, "id" | "text">[];
  limits: JobLimits;
  /** How long the caller wants the texts kept after the job ended. */
  contentMs?: number | undefined;
}

/** The job that was accepted with this `Idempotency-Key`. Throws when it asked for something else. */
export async function findJobByKey(db: SqlDatabase, key: KeyHashes, now: number): Promise<string | undefined> {
  const [row] = await db.all(
    "SELECT id, request_hash FROM jobs WHERE key_hash = ? AND (metadata_expires_at IS NULL OR metadata_expires_at > ?)",
    [key.id, iso(now)],
  );
  if (!row) return undefined;
  return row.request_hash === key.fingerprint ? text(row.id) : refuseReusedKey();
}

/**
 * Accepts a job with its key, or neither. Of several submissions with one key at the same moment one makes the job, and the
 * others get its id.
 */
export async function acceptJob(
  { db, files }: JobStorage,
  { owner, credential, key, input, texts, limits, contentMs = limits.contentMs }: JobSubmission,
  now: number,
): Promise<{ id: string; isNew: boolean }> {
  if (!Number.isSafeInteger(contentMs) || contentMs < 1 || contentMs > limits.maxContentMs)
    throw new TranslationRequestError("INVALID_REQUEST", `The texts of a job can be kept for at most ${limits.maxContentMs} milliseconds`);
  const { targetLocales } = input.request;
  // Each one names a folder, so anything else could lead out of the job's.
  if (targetLocales.some((tag, i) => canonicalLocale(tag) !== tag || targetLocales.indexOf(tag) !== i))
    throw new TranslationRequestError("INVALID_REQUEST", "targetLocales must be different locale tags like pt-PT");
  const earlier = key && (await findJobByKey(db, key, now));
  if (earlier !== undefined) return { id: earlier, isNew: false };

  const id = crypto.randomUUID();
  const salt = crypto.randomUUID();
  const { project, source } = input.settings;
  const uploadEnds = iso(now + UPLOAD_MS);
  await db.batch([{ sql: "INSERT INTO job_uploads (job_id, expires_at) VALUES (?, ?)", params: [id, uploadEnds] }]);
  await files.put(inputPath(id), JSON.stringify(jobInputSchema.parse({ version: 1, ...input, salt }, { jitless: true })));
  const [, accepted = []] = await db.batch([
    // The key of a job whose time is over is free, also before a sweep has deleted that job.
    { sql: "UPDATE jobs SET key_hash = NULL WHERE key_hash = ? AND metadata_expires_at <= ?", params: [key?.id ?? null, iso(now)] },
    {
      sql: `INSERT INTO jobs (id, owner, credential, key_hash, request_hash, project, source, target_locales, status, segments, fingerprint,
              created_at, deadline_at, content_ms, metadata_ms)
            SELECT ?, ?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?, ?, ?, ?, ?
            WHERE EXISTS (SELECT 1 FROM job_uploads WHERE job_id = ? AND expires_at = ?)
            ON CONFLICT (key_hash) DO NOTHING RETURNING id`,
      params: [
        ...[id, owner, credential, key?.id ?? null, key?.fingerprint ?? null, project, source],
        ...[JSON.stringify(targetLocales), texts.length, await segmentsFingerprint(texts, salt)],
        ...[iso(now), iso(now + limits.lifetimeMs), contentMs, Math.max(limits.metadataMs, contentMs)],
        ...[id, uploadEnds],
      ],
    },
    {
      sql: `INSERT INTO job_locales (job_id, locale, status, held_until)
            SELECT jobs.id, value, 'queued', jobs.created_at FROM jobs, json_each(jobs.target_locales) WHERE jobs.id = ?`,
      params: [id],
    },
    { sql: "DELETE FROM job_uploads WHERE job_id IN (SELECT id FROM jobs WHERE id = ?)", params: [id] },
  ]);
  if (accepted.length > 0) return { id, isNew: true };

  await dropUpload({ db, files }, id);
  const faster = key && (await findJobByKey(db, key, now));
  if (faster === undefined) throw new Error(`Job ${id} took too long to store`);
  return { id: faster, isNew: false };
}

/** Deletes an input whose job isn't accepted, and can't be any more. */
async function dropUpload({ db, files }: JobStorage, id: string): Promise<void> {
  await files.deleteFolder(jobFolder(id));
  await db.batch([{ sql: "DELETE FROM job_uploads WHERE job_id = ?", params: [id] }]);
}

const countsOf = (succeeded: number, failed: number, total: number) => ({ total, completed: succeeded + failed, succeeded, failed });

function summaryOf(row: SqlRow, now: number): JobSummary {
  const targetLocales = json<string[]>(row.target_locales);
  return {
    id: text(row.id),
    status: text(row.status) as JobStatus,
    owner: text(row.owner),
    project: text(row.project),
    source: text(row.source),
    targetLocales,
    counts: countsOf(Number(row.succeeded), Number(row.failed), Number(row.segments) * targetLocales.length),
    createdAt: text(row.created_at),
    deadlineAt: text(row.deadline_at),
    startedAt: textOrNone(row.started_at),
    endedAt: textOrNone(row.ended_at),
    contentExpired: Number(row.content_deleted) > 0 || isOver(row.content_expires_at, now),
    contentExpiresAt: textOrNone(row.content_expires_at),
    metadataExpiresAt: textOrNone(row.metadata_expires_at),
  };
}

const isOver = (date: SqlValue | undefined, now: number): boolean => typeof date === "string" && date <= iso(now);

/** Undefined when there's no such job, or none any more. */
export async function loadJob(db: SqlDatabase, id: string, now: number): Promise<Job | undefined> {
  // In one transaction, so that the counts of the locales add up to the job's.
  const [[job] = [], rows = []] = await db.batch([
    { sql: "SELECT * FROM jobs WHERE id = ?", params: [id] },
    { sql: "SELECT locale, status, succeeded, failed, errors FROM job_locales WHERE job_id = ?", params: [id] },
  ]);
  if (!job || isOver(job.metadata_expires_at, now)) return undefined;
  const summary = summaryOf(job, now);
  const byLocale = new Map(rows.map((row) => [text(row.locale), row]));
  const locales = summary.targetLocales.map((locale): [string, Job["locales"][string]] => {
    const row = byLocale.get(locale);
    return [
      locale,
      {
        status: text(row?.status) as JobLocaleStatus,
        counts: countsOf(Number(row?.succeeded), Number(row?.failed), Number(job.segments)),
        errors: json<JobErrorCount[]>(row?.errors),
      },
    ];
  });
  return { ...summary, locales: Object.fromEntries(locales) };
}

export interface JobFilter {
  owner?: string | undefined;
  /** A content source has a name only inside its project. */
  in?: { project: string; source?: string | undefined } | undefined;
  status?: JobStatus | undefined;
  /** In milliseconds. */
  createdAfter?: number | undefined;
  /** Goes on after this job, the last of the page before. */
  after?: Pick<JobSummary, "createdAt" | "id"> | undefined;
  limit: number;
}

/**
 * The newest jobs first. Reads at most `limit` jobs, whatever the filter: each set of filters has its index. Jobs whose own time is
 * over are left out, so a page can be short: only without `next`, the `after` of the next page, is it the last one.
 */
export async function listJobs(db: SqlDatabase, filter: JobFilter, now: number): Promise<{ jobs: JobSummary[]; next: JobFilter["after"] }> {
  const { owner, in: place, status, createdAfter, after, limit } = filter;
  const conditions: [sql: string, ...params: (string | undefined)[]][] = [
    ["owner = ?", owner],
    ["project = ?", place?.project],
    ["source = ?", place?.source],
    ["status = ?", status],
    ["created_at > ?", createdAfter === undefined ? undefined : iso(createdAfter)],
    ["(created_at, id) < (?, ?)", after?.createdAt, after?.id],
  ];
  const used = conditions.filter(([, first]) => first !== undefined);
  const where = used.length === 0 ? "" : `WHERE ${used.map(([sql]) => sql).join(" AND ")}`;
  const rows = await db.all(`SELECT * FROM jobs ${where} ORDER BY created_at DESC, id DESC LIMIT ?`, [
    ...used.flatMap(([, ...params]) => params.map((param) => param ?? null)),
    limit,
  ]);
  const last = rows.length === limit ? rows.at(-1) : undefined;
  return {
    jobs: rows.filter((row) => !isOver(row.metadata_expires_at, now)).map((row) => summaryOf(row, now)),
    next: last && { createdAt: text(last.created_at), id: text(last.id) },
  };
}

/** For a worker: what the caller sent, the settings the job was accepted with and its `salt`. Throws `UnreadableJobFile`. */
export async function loadInput(files: Pick<JobFiles, "get">, id: string): Promise<JobInput & { salt: string }> {
  const { version: _version, ...input } = await readJobFile(files, inputPath(id), jobInputSchema);
  return input;
}

/** A worker's right to one locale. Whoever claims it next gets a higher `epoch`, and nothing is written for an older one. */
export interface LocaleClaim {
  jobId: string;
  locale: string;
  epoch: number;
  /** Random, and part of the names of its files: a name in the database can't confirm a guess of a text. Never stored there. */
  salt: string;
  /** The names of the saved progress files, oldest first. */
  saved: string[];
  succeeded: number;
  failed: number;
  /** As it was at the last write. While the status is `cancelling`, the only thing left to do is to finish the locale. */
  job: {
    status: JobStatus;
    owner: string;
    project: string;
    source: string;
    deadlineAt: number;
    segments: number;
    fingerprint: string;
  };
}

/** The worker's time ran out, or the locale is over. Nothing was written, and whoever has the locale now goes on. */
export class ClaimLostError extends Error {
  constructor({ jobId, locale, epoch }: Pick<LocaleClaim, "jobId" | "locale" | "epoch">) {
    super(`Claim ${epoch} on ${locale} of job ${jobId} is over`);
    this.name = "ClaimLostError";
  }
}

const claimRow = (jobId: string, locale: string): SqlStatement => ({
  sql: `SELECT l.*, j.status AS job_status, j.owner, j.project, j.source, j.deadline_at, j.segments, j.fingerprint
        FROM job_locales l JOIN jobs j ON j.id = l.job_id WHERE l.job_id = ? AND l.locale = ?`,
  params: [jobId, locale],
});

const claimOf = (row: SqlRow, salt: string): LocaleClaim => ({
  jobId: text(row.job_id),
  locale: text(row.locale),
  epoch: Number(row.epoch),
  salt,
  saved: json<string[]>(row.progress),
  succeeded: Number(row.succeeded),
  failed: Number(row.failed),
  job: {
    status: text(row.job_status) as JobStatus,
    owner: text(row.owner),
    project: text(row.project),
    source: text(row.source),
    deadlineAt: Date.parse(text(row.deadline_at)),
    segments: Number(row.segments),
    fingerprint: text(row.fingerprint),
  },
});

/** Takes a locale that nobody holds, until `until`. Undefined while someone does, and once it is over. */
export async function claimLocale(
  db: SqlDatabase,
  { jobId, locale }: Pick<LocaleClaim, "jobId" | "locale">,
  { now, until }: { now: number; until: number },
): Promise<LocaleClaim | undefined> {
  const [claimed = [], , [row] = []] = await db.batch([
    {
      sql: `UPDATE job_locales SET epoch = epoch + 1, status = 'running', held_until = ?
            WHERE job_id = ? AND locale = ? AND ended_at IS NULL AND held_until <= ? RETURNING epoch`,
      params: [iso(until), jobId, locale, iso(now)],
    },
    {
      sql: `UPDATE jobs SET status = 'running', started_at = ? WHERE id = ? AND status = 'queued'
            AND EXISTS (SELECT 1 FROM job_locales WHERE job_id = jobs.id AND status = 'running')`,
      params: [iso(now), jobId],
    },
    claimRow(jobId, locale),
  ]);
  return claimed.length > 0 && row ? claimOf(row, crypto.randomUUID()) : undefined;
}

/**
 * Only the last claim may write, and only while its time lasts. The database adds what went by since `held` was called, so waiting
 * for a file or for the database itself can't hide that the time is over. Never less than nothing, should its clock be behind.
 */
const HELD = `job_id = ? AND locale = ? AND epoch = ? AND ended_at IS NULL AND held_until >
  strftime('%Y-%m-%dT%H:%M:%fZ', ?, printf('%.3f seconds', MAX(0, julianday('now') - julianday(?)) * 86400))`;
const held = ({ jobId, locale, epoch }: LocaleClaim, now: number): SqlValue[] => [jobId, locale, epoch, iso(now), iso(Date.now())];

/**
 * Stores a file, and then the rows that name it. The first of `statements` is the write under the claim. A worker that is late, or
 * whose same call `arrived` before, stores no file: the job's texts may be deleted by now.
 */
async function writeUnderClaim(
  { db, files }: JobStorage,
  claim: LocaleClaim,
  now: number,
  content: object,
  arrived: (row: SqlRow, name: string) => boolean,
  statements: (name: string, isHeld: SqlValue[]) => SqlStatement[],
): Promise<{ row: SqlRow; written: SqlRow[][] }> {
  const isHeld = held(claim, now);
  const { jobId, locale, epoch } = claim;
  const body = JSON.stringify(content);
  const name = await sha256(claim.salt + body);
  const isDone = (row: SqlRow): boolean => row.epoch === epoch && arrived(row, name);

  const [[before] = [], mine = []] = await db.batch([
    claimRow(jobId, locale),
    { sql: `SELECT 1 FROM job_locales WHERE ${HELD}`, params: isHeld },
  ]);
  if (before && isDone(before)) return { row: before, written: [] };
  if (mine.length === 0) throw new ClaimLostError(claim);

  await files.put(localePath(jobId, locale, name), body);
  const written = await db.batch([...statements(name, isHeld), claimRow(jobId, locale)]);
  const [after] = written.at(-1) ?? [];
  if (!after || (written[0]?.length === 0 && !isDone(after))) throw new ClaimLostError(claim);
  return { row: after, written };
}

/**
 * Moves the end of a claim to `until`. With `now` it gives the locale back, and with a later time it also keeps others away until
 * then. Throws `ClaimLostError`, like every write under a claim.
 */
export async function renewClaim(
  db: SqlDatabase,
  claim: LocaleClaim,
  { now, until }: { now: number; until: number },
): Promise<LocaleClaim> {
  const [renewed = [], [row] = []] = await db.batch([
    { sql: `UPDATE job_locales SET held_until = ? WHERE ${HELD} RETURNING epoch`, params: [iso(until), ...held(claim, now)] },
    claimRow(claim.jobId, claim.locale),
  ]);
  if (renewed.length === 0 || !row) throw new ClaimLostError(claim);
  return claimOf(row, claim.salt);
}

/**
 * Saves the outcomes that are new since the last call, each once: they are final, and count from here on. `state` is anything
 * else the worker needs to go on, as JSON. Also renews the claim; the next call takes the claim that this one gives back.
 */
export async function saveProgress(
  storage: JobStorage,
  claim: LocaleClaim,
  { outcomes, state }: { outcomes: ReadonlyMap<string, TranslationOutcome>; state?: unknown },
  { now, until }: { now: number; until: number },
): Promise<LocaleClaim> {
  const count = claim.saved.length;
  const succeeded = [...outcomes.values()].filter(({ status }) => status === "translated").length;
  const { row } = await writeUnderClaim(
    storage,
    claim,
    now,
    { version: 1, outcomes: [...outcomes], state },
    (current, name) => json<string[]>(current.progress)[count] === name,
    (name, isHeld) => [
      {
        sql: `UPDATE job_locales SET progress = json_insert(progress, '$[#]', ?), succeeded = succeeded + ?, failed = failed + ?, held_until = ?
              WHERE ${HELD} AND json_array_length(progress) = ? RETURNING epoch`,
        params: [name, succeeded, outcomes.size - succeeded, iso(until), ...isHeld, count],
      },
    ],
  );
  return claimOf(row, claim.salt);
}

/**
 * All that is saved for a locale. Call it for every claim, also when nothing is saved: `fingerprint` is that of the texts as this app
 * splits them now, with the `salt` of the job's input, and the job counts them as they were split when it was accepted. With
 * `unreadable`, another version of the app split them differently or wrote some of it: then don't translate on. Finish the locale
 * with the outcomes that are here, and `SAVED_WORK_UNREADABLE` for the other texts.
 */
export async function readProgress(
  files: Pick<JobFiles, "get">,
  { jobId, locale, saved, job }: LocaleClaim,
  fingerprint: string,
): Promise<{ outcomes: Map<string, TranslationOutcome>; state: unknown; unreadable?: UnreadableJobFile | undefined }> {
  const outcomes = new Map<string, TranslationOutcome>();
  if (fingerprint !== job.fingerprint)
    return { outcomes, state: undefined, unreadable: new UnreadableJobFile("segments", jobFolder(jobId)) };
  let state: unknown;
  let unreadable: UnreadableJobFile | undefined;
  const read = async (name: string) => {
    try {
      return await readJobFile(files, localePath(jobId, locale, name), progressSchema);
    } catch (error) {
      if (error instanceof UnreadableJobFile) return error;
      throw error;
    }
  };
  for (const progress of await Promise.all(saved.map(read))) {
    if (progress instanceof UnreadableJobFile) {
      unreadable ??= progress;
      continue;
    }
    for (const [id, outcome] of progress.outcomes) outcomes.set(id, outcome);
    state = progress.state;
  }
  return { outcomes, state, unreadable };
}

/** In words, for a text that was cancelled before it was translated. */
export const CANCELLED_MESSAGE = "The job was cancelled before this text was translated";

function tally(errors: readonly JobProblem[]): JobErrorCount[] {
  const counts = new Map<string, JobErrorCount>();
  for (const { code, message } of errors) {
    const known = counts.get(code);
    if (known) known.count++;
    else counts.set(code, { code, message, count: 1 });
  }
  return [...counts.values()];
}

/**
 * Ends the job when its last locale is over. In the same transaction as whatever ends a locale, so of two that end at the same
 * moment the second one always sees both.
 */
const endJob = (jobId: string, now: number): SqlStatement => {
  const has = (statuses: string) => `EXISTS (SELECT 1 FROM job_locales WHERE job_id = jobs.id AND ${statuses})`;
  const later = (column: string) => `strftime('%Y-%m-%dT%H:%M:%fZ', ?, (${column} / 1000.0) || ' seconds')`;
  return {
    sql: `UPDATE jobs SET ended_at = ?, content_expires_at = ${later("content_ms")}, metadata_expires_at = ${later("metadata_ms")},
            status = CASE WHEN NOT ${has("status <> 'success'")} THEN 'success' WHEN ${has("status = 'cancelled'")} THEN 'cancelled'
              WHEN ${has("status IN ('success', 'partial')")} THEN 'partial' ELSE 'failed' END
          WHERE id = ? AND ended_at IS NULL AND NOT ${has("ended_at IS NULL")} RETURNING id`,
    params: [iso(now), iso(now), iso(now), jobId],
  };
};

/**
 * Ends a locale with its result, and with the last one the job. `succeeded` and `failed` count all its texts, saved ones included,
 * without those that have a `CANCELLED` error in the result: any of those makes the locale `cancelled`. A text that was saved as
 * translated stays one that succeeded, also when the finished content can't be used. Each error's `message` also goes in the
 * database, so it must be one of the fixed ones and never quote anything; `details` stay in the file. Safe to repeat: `jobEnded` is
 * only true for the call that ended the job.
 */
export async function finishLocale(
  storage: JobStorage,
  claim: LocaleClaim,
  { result, succeeded, failed }: { result: JobResult; succeeded: number; failed: number },
  now: number,
): Promise<{ jobEnded: boolean }> {
  const status: JobLocaleStatus = result.errors.some(({ code }) => code === "CANCELLED") ? "cancelled" : result.status;
  const { written } = await writeUnderClaim(
    storage,
    claim,
    now,
    { version: 1, result },
    (current, name) => current.result === name,
    (name, isHeld) => [
      {
        sql: `UPDATE job_locales SET status = ?, ended_at = ?, result = ?, errors = ?, succeeded = MAX(succeeded, ?),
                failed = MAX(failed, MIN(?, (SELECT segments FROM jobs WHERE id = job_id) - MAX(succeeded, ?)))
              WHERE ${HELD} RETURNING epoch`,
        params: [status, iso(now), name, JSON.stringify(tally(result.errors)), succeeded, failed, succeeded, ...isHeld],
      },
      endJob(claim.jobId, now),
    ],
  );
  return { jobEnded: written[1]?.length === 1 };
}

/**
 * Asks a job to stop. Locales that nobody started are over at once, and the others when a worker finishes them with what they have,
 * so what is translated stays. Changes nothing for a job that is over or was asked before.
 */
export async function cancelJob(db: SqlDatabase, id: string, now: number): Promise<void> {
  await db.batch([
    { sql: "UPDATE jobs SET status = 'cancelling' WHERE id = ? AND status IN ('queued', 'running')", params: [id] },
    {
      sql: `UPDATE job_locales SET status = 'cancelled', ended_at = ?, errors = json_array(json_object('code', 'CANCELLED', 'message', ?,
              'count', (SELECT segments FROM jobs WHERE id = job_id)))
            WHERE job_id = ? AND epoch = 0 AND ended_at IS NULL`,
      params: [iso(now), CANCELLED_MESSAGE, id],
    },
    endJob(id, now),
  ]);
}

/** Locales that nobody holds since `since` or longer, the longest waiting first: never started, given back, or left by a worker that died. */
export async function findFreeLocales(
  db: SqlDatabase,
  { since, limit }: { since: number; limit: number },
): Promise<Pick<LocaleClaim, "jobId" | "locale">[]> {
  const rows = await db.all(
    "SELECT job_id, locale FROM job_locales WHERE ended_at IS NULL AND held_until <= ? ORDER BY held_until LIMIT ?",
    [iso(since), limit],
  );
  return rows.map((row) => ({ jobId: text(row.job_id), locale: text(row.locale) }));
}

/**
 * A locale's result, from when the locale is over until the texts expire; undefined outside that time, and for a locale that was
 * cancelled before anyone started it. Throws `UnreadableJobFile`. Its `details` quote the glossary: take them out for a reader
 * without `glossary:read`.
 */
export async function loadResult({ db, files }: JobStorage, id: string, locale: string, now: number): Promise<JobResult | undefined> {
  const find = () =>
    db.all(
      `SELECT l.result, j.content_expires_at FROM job_locales l JOIN jobs j ON j.id = l.job_id
       WHERE l.job_id = ? AND l.locale = ? AND l.result IS NOT NULL AND j.content_deleted = 0`,
      [id, locale],
    );
  const [row] = await find();
  if (!row || isOver(row.content_expires_at, now)) return undefined;
  try {
    return (await readJobFile(files, localePath(id, locale, text(row.result)), resultFileSchema)).result;
  } catch (error) {
    // The texts may have been deleted since the row was read.
    if (error instanceof UnreadableJobFile && error.reason === "missing" && (await find()).length === 0) return undefined;
    throw error;
  }
}

/** Deletes the texts of a job that is over, and keeps the job. False while it isn't over, and when there is no such job. */
export async function deleteJobContent({ db, files }: JobStorage, id: string, now: number): Promise<boolean> {
  // Out of reach first. If the rest fails, a sweep finds the job as an expired one.
  const over = await db.all(
    `UPDATE jobs SET content_expires_at = MIN(content_expires_at, ?), content_deleted = MAX(content_deleted, 1)
     WHERE id = ? AND ended_at IS NOT NULL RETURNING id`,
    [iso(now), id],
  );
  if (over.length === 0) return false;
  await files.deleteFolder(jobFolder(id));
  await db.batch([{ sql: "UPDATE jobs SET content_deleted = 2 WHERE id = ?", params: [id] }]);
  return true;
}

/**
 * Deletes what is due, up to `limit` of each: expired texts, inputs whose job was never accepted, and jobs whose own time is over.
 * Run it regularly. Two at once do no harm. One that fails doesn't stop the others of its turn, and the next sweep tries it again.
 */
export async function sweepJobs(storage: JobStorage, { now, limit }: { now: number; limit: number }): Promise<void> {
  const { db, files } = storage;
  const [contents = [], uploads = [], jobs = []] = await db.batch([
    {
      sql: "SELECT id FROM jobs WHERE content_deleted < 2 AND content_expires_at <= ? ORDER BY content_expires_at LIMIT ?",
      params: [iso(now), limit],
    },
    { sql: "SELECT job_id AS id FROM job_uploads WHERE expires_at <= ? ORDER BY expires_at LIMIT ?", params: [iso(now), limit] },
    {
      sql: "SELECT id FROM jobs WHERE metadata_expires_at <= ? AND content_deleted = 2 ORDER BY metadata_expires_at LIMIT ?",
      params: [iso(now), limit],
    },
  ]);
  const abandon = async (id: string): Promise<void> => {
    // The row changes first: then its job can't be accepted any more. Without a row it was, since the list above.
    const [taken = []] = await db.batch([
      { sql: "UPDATE job_uploads SET expires_at = '' WHERE job_id = ? RETURNING job_id", params: [id] },
    ]);
    if (taken.length > 0) await dropUpload(storage, id);
  };
  const forget = async (id: string): Promise<void> => {
    // Again: a worker that had lost its claim may have written a file after the texts were deleted.
    await files.deleteFolder(jobFolder(id));
    await db.batch([
      { sql: "DELETE FROM job_locales WHERE job_id = ?", params: [id] },
      { sql: "DELETE FROM jobs WHERE id = ?", params: [id] },
    ]);
  };
  const done = await Promise.allSettled([
    ...contents.map(({ id }) => deleteJobContent(storage, text(id), now)),
    ...uploads.map(({ id }) => abandon(text(id))),
    ...jobs.map(({ id }) => forget(text(id))),
  ]);
  const failed = done.find((result) => result.status === "rejected");
  if (failed) throw failed.reason;
}
