// Web APIs only: tests/job-storage.test.ts runs this with SQLite and files, and tests/workerd/job-storage.test.ts with D1 and R2.
import type { ProviderErrorInfo, TranslationFinding, TranslationOutcome } from "@cloudflare/polystella-core";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { type JobResult, jobResultSchema, jobSchema } from "../../src/jobs/contract.js";
import { type JobInput, jobFolder, localePath, segmentsFingerprint } from "../../src/jobs/files.js";
import { jobLimits } from "../../src/jobs/limits.js";
import {
  CANCELLED_MESSAGE,
  ClaimLostError,
  type JobStorage,
  type JobSubmission,
  type LocaleClaim,
  acceptJob,
  cancelJob,
  claimLocale,
  deleteJobContent,
  findFreeLocales,
  findJobByKey,
  finishLocale,
  listJobs,
  loadInput,
  loadJob,
  loadResult,
  readProgress,
  renewClaim,
  saveProgress,
  sweepJobs,
} from "../../src/jobs/store.js";
import { migrate } from "../../src/server/sql.js";
import { hashKey } from "../../src/translation/replay.js";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const NOW = Date.parse("2027-01-31T09:30:00.000Z");
const at = (time: number): string => new Date(time).toISOString();
const OWNER = "service-account:ci";
const TEXTS = ["a", "b", "c", "d"].map((id) => ({ id, text: `Text ${id}` }));

const request = (targetLocales: string[], content = "Hello"): JobInput["request"] => ({ content, targetLocales, cache: "default" });
const inputFor = (body: JobInput["request"], place: { project?: string; source?: string } = {}): JobInput => ({
  request: body,
  settings: {
    project: "bookshop",
    source: "default",
    ...place,
    sourceLocale: "en-US",
    format: "text",
    fields: [],
    messageSyntax: "polystella",
    release: 3,
    models: Object.fromEntries(body.targetLocales.map((locale) => [locale, { chain: ["alpha", "beta"], maxTokens: 8192 }])),
  },
});

const done = (translation: string): TranslationOutcome => ({ status: "translated", translation, modelId: "alpha", attempts: 1 });
const broken: TranslationOutcome = { status: "failed", codes: ["MARKUP_MISMATCH"], reasons: ["lost a link"], attempts: 3 };

const usage = { calls: 1, inputTokens: 10, cachedInputTokens: 0, outputTokens: 5, reasoningTokens: 0, complete: true };
const resultOf = (status: JobResult["status"], ...codes: JobResult["errors"][number]["code"][]): JobResult => ({
  status,
  ...(status === "failed" ? {} : { content: "Bonjour" }),
  modelsUsed: status === "failed" ? [] : ["alpha"],
  warnings: [],
  errors: codes.map((code, i) => ({ code, message: `About ${code}`, segment: `${i + 1}` })),
  usage,
  cache: { hits: 0, misses: 4, bypassed: 0 },
});
const FINISHED = {
  success: { result: resultOf("success"), succeeded: 4, failed: 0 },
  partial: { result: resultOf("partial", "MARKUP_MISMATCH"), succeeded: 3, failed: 1 },
  failed: { result: resultOf("failed", "PROVIDER_ERROR", "PROVIDER_ERROR", "PROVIDER_ERROR", "PROVIDER_ERROR"), succeeded: 0, failed: 4 },
  cancelled: { result: resultOf("partial", "CANCELLED", "CANCELLED"), succeeded: 2, failed: 0 },
};

const PROGRESS = { outcomes: new Map([["a", done("A")]]) };
const SOON = { now: NOW, until: NOW + HOUR };

export function defineJobStorageScenario(host: () => JobStorage, where: string): void {
  describe(`background jobs in storage ${where}`, () => {
    let storage: JobStorage;

    beforeAll(async () => {
      storage = host();
      await migrate(storage.db);
    });
    beforeEach(async () => {
      await storage.db.batch(["jobs", "job_locales", "job_uploads"].map((table) => ({ sql: `DELETE FROM ${table}` })));
    });

    const submission = async (
      {
        key,
        body = request(["fr-FR", "pt-PT"]),
        ...rest
      }: Partial<Omit<JobSubmission, "key">> & { key?: string; body?: JobInput["request"] } = {},
      place = {},
    ): Promise<JobSubmission> => ({
      owner: OWNER,
      credential: "key-1",
      key: key === undefined ? undefined : await hashKey(rest.owner ?? OWNER, "jobs", key, body),
      input: inputFor(body, place),
      texts: TEXTS,
      limits: jobLimits(),
      ...rest,
    });
    const accept = async (locales?: string[], options: Parameters<typeof submission>[0] = {}, now = NOW): Promise<string> =>
      (await acceptJob(storage, await submission({ ...(locales ? { body: request(locales) } : {}), ...options }), now)).id;
    /** As a worker gets it: from the texts and the job's input. */
    const fingerprintOf = async (id: string, texts = TEXTS) => segmentsFingerprint(texts, (await loadInput(storage.files, id)).salt);
    const claim = async (jobId: string, locale: string, now = NOW, until = now + HOUR): Promise<LocaleClaim> => {
      const claimed = await claimLocale(storage.db, { jobId, locale }, { now, until });
      if (!claimed) throw new Error(`${locale} is not free`);
      return claimed;
    };
    const load = async (id: string, now = NOW) => {
      const job = await loadJob(storage.db, id, now);
      if (!job) throw new Error("There is no such job");
      expect(jobSchema.parse(job)).toEqual(job);
      return job;
    };
    const rows = async (table: string) => storage.db.all(`SELECT * FROM ${table}`);

    /** Storage where the first write that `when` picks fails: before it is made, or after, with only the answer lost. */
    function failing(when: (what: string) => boolean, moment: "before" | "after"): JobStorage {
      let armed = true;
      const guard = async <T>(what: string, work: () => Promise<T>): Promise<T> => {
        const fails = armed && when(what);
        if (fails) armed = false;
        if (fails && moment === "before") throw new Error("storage failed");
        const result = await work();
        if (fails) throw new Error("the answer was lost");
        return result;
      };
      const { db, files } = storage;
      return {
        db: {
          all: (sql, params) => guard(sql, () => db.all(sql, params)),
          batch: (statements) => guard(statements.map(({ sql }) => sql).join("; "), () => db.batch(statements)),
        },
        files: {
          get: (key) => files.get(key),
          put: (key, body) => guard(`put ${key}`, () => files.put(key, body)),
          deleteFolder: (folder) => guard(`delete ${folder}`, () => files.deleteFolder(folder)),
        },
      };
    }

    describe("accepting", () => {
      it("stores a job that waits, with what the caller chose and the settings of that moment", async () => {
        const body = { ...request(["fr-FR", "pt-PT"]), model: { temperature: 0.2 } };
        const given = await submission({ body });
        const secret = { ...given.input.settings, apiKey: "SECRET", models: { "fr-FR": { chain: ["alpha"], apiKey: "SECRET" } } };
        const { id } = await acceptJob(storage, { ...given, input: { request: body, settings: secret } }, NOW);
        const waiting = { status: "queued", counts: { total: 4, completed: 0, succeeded: 0, failed: 0 }, errors: [] };
        expect(await load(id)).toEqual({
          id,
          status: "queued",
          owner: OWNER,
          project: "bookshop",
          source: "default",
          targetLocales: ["fr-FR", "pt-PT"],
          counts: { total: 8, completed: 0, succeeded: 0, failed: 0 },
          createdAt: at(NOW),
          deadlineAt: at(NOW + DAY),
          contentExpired: false,
          locales: { "fr-FR": waiting, "pt-PT": waiting },
        });
        expect((await rows("jobs"))[0]).toMatchObject({ credential: "key-1" });
        const { settings, request: sent } = await loadInput(storage.files, id);
        expect(sent).toEqual(body);
        expect(settings).toEqual({ ...inputFor(body).settings, models: { "fr-FR": { chain: ["alpha"] } } });
        expect(await storage.files.get(`${jobFolder(id)}/input.json`)).not.toContain("SECRET");
        expect(await rows("job_uploads")).toEqual([]);
      });

      it("keeps no hash in the database that can confirm a guess of a text", async () => {
        for (const key of ["one", "two"]) {
          const id = await accept(["fr-FR"], { key });
          const progress = { outcomes: new Map([["a", done("A")]]) };
          const mine = await saveProgress(storage, await claim(id, "fr-FR"), progress, { now: NOW, until: NOW + HOUR });
          await finishLocale(storage, mine, FINISHED.success, NOW);
        }
        // The key, the request, the texts, the progress and the result of two jobs that differ in nothing but the key.
        const hashes = JSON.stringify([await rows("jobs"), await rows("job_locales")]).match(/[0-9a-f]{64}/g) ?? [];
        expect(hashes).toHaveLength(10);
        expect(new Set(hashes).size).toBe(10);
      });

      it("makes one job of identical submissions at the same moment", async () => {
        const same = await submission({ key: "order-1" });
        const answers = await Promise.all(Array.from({ length: 5 }, () => acceptJob(storage, same, NOW)));
        expect(new Set(answers.map(({ id }) => id)).size).toBe(1);
        expect(answers.filter(({ isNew }) => isNew)).toHaveLength(1);
        expect(await rows("jobs")).toHaveLength(1);
        expect(await rows("job_locales")).toHaveLength(2);
        expect(await rows("job_uploads")).toEqual([]);
        expect(await acceptJob(storage, same, NOW + 1)).toEqual({ id: answers[0]?.id, isNew: false });
      });

      it("refuses a key that came with another request, also at the same moment", async () => {
        const [first, changed] = [
          await submission({ key: "order-1" }),
          await submission({ key: "order-1", body: request(["fr-FR"], "Bye") }),
        ];
        const answers = await Promise.allSettled([acceptJob(storage, first, NOW), acceptJob(storage, changed, NOW)]);
        const refused = answers.filter((answer) => answer.status === "rejected");
        expect(refused).toMatchObject([{ reason: { code: "IDEMPOTENCY_KEY_REUSED" } }]);
        expect(await rows("jobs")).toHaveLength(1);
        expect(await rows("job_uploads")).toEqual([]);
        const later = answers[0].status === "rejected" ? first : changed;
        await expect(acceptJob(storage, later, NOW)).rejects.toMatchObject({ code: "IDEMPOTENCY_KEY_REUSED" });
      });

      it("keeps the keys of two owners apart, and a job without a key", async () => {
        const ids = [await accept(undefined, { key: "k" }), await accept(undefined, { key: "k", owner: "inger@example.com" })];
        ids.push(await accept(), await accept());
        expect(new Set(ids).size).toBe(4);
      });

      it("leaves the key free when a submission is refused", async () => {
        const tooLong = await submission({ key: "order-1", contentMs: 31 * DAY });
        await expect(acceptJob(storage, tooLong, NOW)).rejects.toMatchObject({ code: "INVALID_REQUEST" });
        expect(await acceptJob(storage, await submission({ key: "order-1", contentMs: 30 * DAY }), NOW)).toMatchObject({ isNew: true });
      });

      it.each([["../../other"], ["fr-FR/.."], ["fr-fr"], ["fr-FR", "fr-FR"]])(
        "stores nothing for the locales %s %s",
        async (...locales) => {
          const given = await submission({ body: request(locales.filter(Boolean)) });
          await expect(acceptJob(storage, given, NOW)).rejects.toMatchObject({ code: "INVALID_REQUEST" });
          expect([await rows("jobs"), await rows("job_uploads")]).toEqual([[], []]);
        },
      );

      it.each([
        ["its row", "INTO job_uploads"],
        ["the file", "put "],
        ["the job", "INTO jobs"],
      ])("stores neither job nor key when it fails at %s, and forgets the input later", async (_, step) => {
        const given = await submission({ key: "order-1" });
        await expect(
          acceptJob(
            failing((what) => what.includes(step), "before"),
            given,
            NOW,
          ),
        ).rejects.toThrow("storage failed");
        expect([await rows("jobs"), await rows("job_locales")]).toEqual([[], []]);
        const [upload] = await rows("job_uploads");
        expect(await findJobByKey(storage.db, given.key as NonNullable<typeof given.key>, NOW)).toBeUndefined();

        const { id } = await acceptJob(storage, given, NOW);
        await sweepJobs(storage, { now: NOW + 2 * DAY, limit: 10 });
        expect(await rows("job_uploads")).toEqual([]);
        if (upload) expect(await storage.files.get(`${jobFolder(String(upload.job_id))}/input.json`)).toBeNull();
        expect(await loadInput(storage.files, id)).toBeDefined();
      });

      it("finds the job again when only the answer was lost", async () => {
        const given = await submission({ key: "order-1" });
        await expect(
          acceptJob(
            failing((what) => what.includes("INTO jobs"), "after"),
            given,
            NOW,
          ),
        ).rejects.toThrow("the answer was lost");
        const [stored] = await rows("jobs");
        expect(await acceptJob(storage, given, NOW)).toEqual({ id: stored?.id, isNew: false });
        expect(await loadInput(storage.files, String(stored?.id))).toEqual({ ...given.input, salt: expect.any(String) });
      });

      it("accepts nothing whose input a sweep took for abandoned", async () => {
        const slow: JobStorage = {
          ...storage,
          files: {
            ...storage.files,
            put: async (key, body) => {
              await storage.files.put(key, body);
              await sweepJobs(storage, { now: NOW + 2 * DAY, limit: 10 });
            },
          },
        };
        await expect(acceptJob(slow, await submission({ key: "order-1" }), NOW)).rejects.toThrow("took too long");
        expect(await rows("jobs")).toEqual([]);
      });

      it("keeps the key as long as the job, and at least an hour after the job ended", async () => {
        const limits = jobLimits({ metadataMs: HOUR, contentMs: 1000 });
        const given = await submission({ key: "order-1", limits, body: request(["fr-FR"]) });
        const { id } = await acceptJob(storage, given, NOW);
        const ended = NOW + 3 * DAY;
        expect(await acceptJob(storage, given, ended)).toEqual({ id, isNew: false });
        await finishLocale(storage, await claim(id, "fr-FR", ended), FINISHED.success, ended);
        await deleteJobContent(storage, id, ended);
        expect(await acceptJob(storage, given, ended + HOUR - 1)).toEqual({ id, isNew: false });
        // Free from then on, whether or not a sweep came by.
        const next = await acceptJob(storage, given, ended + HOUR);
        expect(next).toMatchObject({ isNew: true });
        expect(await loadJob(storage.db, id, ended + HOUR)).toBeUndefined();
        await sweepJobs(storage, { now: ended + HOUR, limit: 10 });
        expect(await rows("jobs")).toMatchObject([{ id: next.id }]);
      });
    });

    describe("working on a locale", () => {
      it("gives a locale to one worker at a time, and its job starts with the first", async () => {
        const id = await accept();
        const claims = await Promise.all(
          Array.from({ length: 5 }, () => claimLocale(storage.db, { jobId: id, locale: "fr-FR" }, { now: NOW, until: NOW + MINUTE })),
        );
        const [mine] = claims.filter((claimed) => claimed !== undefined);
        expect(claims.filter((claimed) => claimed !== undefined)).toHaveLength(1);
        expect(mine).toEqual({
          jobId: id,
          locale: "fr-FR",
          epoch: 1,
          salt: expect.any(String),
          saved: [],
          succeeded: 0,
          failed: 0,
          job: {
            status: "running",
            owner: OWNER,
            project: "bookshop",
            source: "default",
            deadlineAt: NOW + DAY,
            segments: 4,
            fingerprint: await fingerprintOf(id),
          },
        });
        expect(await load(id)).toMatchObject({
          status: "running",
          startedAt: at(NOW),
          locales: { "fr-FR": { status: "running" }, "pt-PT": { status: "queued" } },
        });
        await claim(id, "pt-PT", NOW + 5);
        expect((await load(id)).startedAt).toBe(at(NOW));
        expect(await claimLocale(storage.db, { jobId: "none", locale: "fr-FR" }, { now: NOW, until: NOW + 1 })).toBeUndefined();
      });

      it("finds what nobody started, what was given back and what a worker left, the longest waiting first", async () => {
        const id = await accept(["de-DE", "fr-FR", "pt-PT", "sv-SE"]);
        await claim(id, "fr-FR", NOW, NOW + MINUTE);
        await renewClaim(storage.db, await claim(id, "pt-PT"), { now: NOW + 5, until: NOW + 5 });
        await finishLocale(storage, await claim(id, "sv-SE"), FINISHED.success, NOW);
        const free = async (since: number, limit = 10) => (await findFreeLocales(storage.db, { since, limit })).map(({ locale }) => locale);
        expect(await free(NOW - 1)).toEqual([]);
        expect(await free(NOW)).toEqual(["de-DE"]);
        expect(await free(NOW + MINUTE)).toEqual(["de-DE", "pt-PT", "fr-FR"]);
        expect(await free(NOW + MINUTE, 2)).toEqual(["de-DE", "pt-PT"]);
        expect(await claim(id, "fr-FR", NOW + MINUTE)).toMatchObject({ epoch: 2 });
      });

      it("counts saved outcomes in the locale and the job, and hands them to the next worker", async () => {
        const id = await accept();
        let mine = await claim(id, "fr-FR", NOW, NOW + MINUTE);
        mine = await saveProgress(
          storage,
          mine,
          { outcomes: new Map([["a", done("A")]]), state: { calls: 1 } },
          { now: NOW, until: NOW + MINUTE },
        );
        const more = new Map([
          ["b", broken],
          ["c", done("C")],
        ]);
        mine = await saveProgress(storage, mine, { outcomes: more, state: { calls: 4 } }, { now: NOW, until: NOW + MINUTE });
        expect(mine).toMatchObject({ succeeded: 2, failed: 1 });
        const counts = { completed: 3, succeeded: 2, failed: 1 };
        expect(await load(id)).toMatchObject({
          counts: { total: 8, ...counts },
          locales: { "fr-FR": { counts: { total: 4, ...counts } } },
        });

        const next = await claim(id, "fr-FR", NOW + MINUTE);
        const all = new Map<string, TranslationOutcome>([["a", done("A")], ...more]);
        expect(await readProgress(storage.files, next, await fingerprintOf(id))).toEqual({ outcomes: all, state: { calls: 4 } });
        const last = await saveProgress(
          storage,
          next,
          { outcomes: new Map([["d", done("D")]]) },
          { now: NOW + MINUTE, until: NOW + 2 * MINUTE },
        );
        expect(last).toMatchObject({ epoch: 2, succeeded: 3, failed: 1 });
        await finishLocale(storage, last, FINISHED.partial, NOW + MINUTE + 1);
        expect((await load(id)).counts).toEqual({ total: 8, completed: 4, succeeded: 3, failed: 1 });
      });

      it("keeps every field of an outcome", async () => {
        // Each field is required here, so one that Core adds is a type error until the saved files keep it too.
        type Every<Status> = Required<Extract<TranslationOutcome, { status: Status }>> & { findings: Required<TranslationFinding>[] };
        const notes = { attempts: 2, warnings: ["w"], findings: [{ id: "a", severity: "advisory" as const, message: "m", rule: "r" }] };
        const translated: Every<"translated"> = { status: "translated", translation: "A", modelId: "alpha", ...notes };
        const providerError: Required<ProviderErrorInfo> = { kind: "busy", status: 429, code: "3040", retryAfterMs: 1000 };
        const failed: Every<"failed"> = {
          status: "failed",
          codes: ["PROVIDER_ERROR"],
          reasons: ["r"],
          providerError,
          modelId: "alpha",
          ...notes,
        };
        const outcomes = new Map<string, TranslationOutcome>([
          ["a", translated],
          ["b", failed],
        ]);
        const saved = await saveProgress(storage, await claim(await accept(), "fr-FR"), { outcomes }, SOON);
        expect((await readProgress(storage.files, saved, await fingerprintOf(saved.jobId))).outcomes).toEqual(outcomes);
      });

      it("counts progress once when only the answer was lost", async () => {
        const id = await accept();
        const mine = await claim(id, "fr-FR");
        const [progress, times] = [{ outcomes: new Map([["a", done("A")]]) }, { now: NOW, until: NOW + HOUR }];
        await expect(
          saveProgress(
            failing((what) => what.includes("json_insert"), "after"),
            mine,
            progress,
            times,
          ),
        ).rejects.toThrow("lost");
        const next = await saveProgress(storage, mine, progress, times);
        expect(next).toMatchObject({ succeeded: 1, saved: [expect.any(String)] });
        expect((await load(id)).counts.succeeded).toBe(1);
        // The older claim can't add to what came after it.
        await expect(saveProgress(storage, mine, { outcomes: new Map([["b", done("B")]]) }, times)).rejects.toThrow(ClaimLostError);
      });

      it.each(["nobody else has it yet", "someone took it over"])("lets a worker write nothing once its time is over: %s", async (then) => {
        const id = await accept(["fr-FR"]);
        const late = NOW + MINUTE;
        const mine = await claim(id, "fr-FR", NOW, late);
        const progress = { outcomes: new Map([["a", done("A")]]) };
        const kept = await saveProgress(storage, mine, progress, { now: NOW, until: late });
        if (then !== "nobody else has it yet") await claim(id, "fr-FR", late);
        const before = [await rows("jobs"), await rows("job_locales")];
        const times = { now: late, until: late + HOUR };
        await expect(renewClaim(storage.db, kept, times)).rejects.toThrow(ClaimLostError);
        await expect(saveProgress(storage, kept, { outcomes: new Map([["b", done("B")]]) }, times)).rejects.toThrow(ClaimLostError);
        await expect(finishLocale(storage, kept, FINISHED.success, late)).rejects.toThrow(ClaimLostError);
        expect([await rows("jobs"), await rows("job_locales")]).toEqual(before);
        const next = then === "nobody else has it yet" ? await claim(id, "fr-FR", late) : { ...kept, epoch: 2 };
        expect((await readProgress(storage.files, next, await fingerprintOf(id))).outcomes).toEqual(progress.outcomes);
        expect(await finishLocale(storage, next, FINISHED.success, late + 1)).toEqual({ jobEnded: true });
      });
    });

    // Nobody took over, so only the time can refuse these.
    it.each<[string, "put" | "UPDATE job_locales", (at: JobStorage, mine: LocaleClaim) => Promise<unknown>]>([
      ["progress whose file took too long", "put", (at, mine) => saveProgress(at, mine, PROGRESS, SOON)],
      ["a result whose file took too long", "put", (at, mine) => finishLocale(at, mine, FINISHED.success, NOW)],
      ["progress that waited for the database", "UPDATE job_locales", (at, mine) => saveProgress(at, mine, PROGRESS, SOON)],
      ["a result that waited for the database", "UPDATE job_locales", (at, mine) => finishLocale(at, mine, FINISHED.success, NOW)],
      ["a renewal that waited for the database", "UPDATE job_locales", (at, mine) => renewClaim(at.db, mine, SOON)],
    ])("refuses %s until the claim was over", async (_, slowCall, write) => {
      const mine = await claim(await accept(["fr-FR"]), "fr-FR");
      let before: unknown[] = [];
      // The claim ends inside the slow call, so a slow machine can't end it any earlier.
      const wait = async (what: string): Promise<void> => {
        if (!what.includes(slowCall)) return;
        await storage.db.batch([{ sql: "UPDATE job_locales SET held_until = ?", params: [at(NOW + 20)] }]);
        before = [await rows("jobs"), await rows("job_locales")];
        await new Promise((resolve) => setTimeout(resolve, 40));
      };
      const slow: JobStorage = {
        db: { ...storage.db, batch: (all) => wait(all.map(({ sql }) => sql).join()).then(() => storage.db.batch(all)) },
        files: { ...storage.files, put: (key, body) => wait("put").then(() => storage.files.put(key, body)) },
      };
      await expect(write(slow, mine)).rejects.toThrow(ClaimLostError);
      expect(before).toHaveLength(2);
      expect([await rows("jobs"), await rows("job_locales")]).toEqual(before);
    });

    it("refuses a write after the claim when the database's clock is behind the worker's", async () => {
      const mine = await claim(await accept(["fr-FR"]), "fr-FR", NOW, NOW + MINUTE);
      const ahead = vi.spyOn(Date, "now").mockReturnValue(Date.now() + HOUR);
      try {
        await expect(renewClaim(storage.db, mine, { now: NOW + MINUTE, until: NOW + HOUR })).rejects.toThrow(ClaimLostError);
      } finally {
        ahead.mockRestore();
      }
    });

    describe("ending", () => {
      it("ends a job once when its last two locales finish at the same moment", async () => {
        const id = await accept();
        const [french, portuguese] = [await claim(id, "fr-FR"), await claim(id, "pt-PT")];
        const answers = await Promise.all([
          finishLocale(storage, french, FINISHED.success, NOW + 10),
          finishLocale(storage, portuguese, FINISHED.partial, NOW + 10),
        ]);
        expect(answers.filter(({ jobEnded }) => jobEnded)).toHaveLength(1);
        const ended = await load(id);
        expect(ended).toMatchObject({
          status: "partial",
          counts: { total: 8, completed: 8, succeeded: 7, failed: 1 },
          endedAt: at(NOW + 10),
          contentExpired: false,
          contentExpiresAt: at(NOW + 10 + 7 * DAY),
          metadataExpiresAt: at(NOW + 10 + 30 * DAY),
          locales: { "pt-PT": { status: "partial", errors: [{ code: "MARKUP_MISMATCH", message: "About MARKUP_MISMATCH", count: 1 }] } },
        });
        // A repeated finish, and one that says something else by now.
        expect(await finishLocale(storage, french, FINISHED.success, NOW + HOUR / 2)).toEqual({ jobEnded: false });
        await expect(finishLocale(storage, french, FINISHED.failed, NOW + 20)).rejects.toThrow(ClaimLostError);
        expect(await load(id)).toEqual(ended);
        const result = await loadResult(storage, id, "fr-FR", NOW + 20);
        expect(jobResultSchema.parse(result)).toEqual(FINISHED.success.result);
      });

      type End = keyof typeof FINISHED;
      it.each<[End, End[]]>([
        ["success", ["success", "success"]],
        ["partial", ["success", "partial"]],
        ["partial", ["success", "failed"]],
        ["partial", ["partial", "partial"]],
        ["failed", ["failed", "failed"]],
        ["cancelled", ["success", "cancelled"]],
        ["cancelled", ["failed", "cancelled"]],
      ])("is %s when its locales are %s", async (status, ends) => {
        const locales = ["fr-FR", "pt-PT"];
        const id = await accept(locales);
        for (const [i, end] of ends.entries()) await finishLocale(storage, await claim(id, locales[i] ?? ""), FINISHED[end], NOW);
        const job = await load(id);
        expect(job.status).toBe(status);
        expect(Object.values(job.locales).map((locale) => locale.status)).toEqual(ends);
        const [succeeded, failed] = (["succeeded", "failed"] as const).map((count) =>
          ends.reduce((sum, end) => sum + FINISHED[end][count], 0),
        );
        expect(job.counts).toEqual({ total: 8, completed: (succeeded ?? 0) + (failed ?? 0), succeeded, failed });
      });

      it("goes on after a stop between the result's file and its row", async () => {
        const id = await accept(["fr-FR"]);
        const mine = await claim(id, "fr-FR", NOW, NOW + MINUTE);
        const stopped = failing((what) => what.includes("UPDATE job_locales"), "before");
        await expect(finishLocale(stopped, mine, FINISHED.failed, NOW)).rejects.toThrow("storage failed");
        expect(await load(id)).toMatchObject({ status: "running", counts: { completed: 0 } });
        expect(await loadResult(storage, id, "fr-FR", NOW)).toBeUndefined();
        expect(await findFreeLocales(storage.db, { since: NOW + MINUTE, limit: 1 })).toEqual([{ jobId: id, locale: "fr-FR" }]);
        expect(await finishLocale(storage, await claim(id, "fr-FR", NOW + MINUTE), FINISHED.success, NOW + MINUTE + 1)).toEqual({
          jobEnded: true,
        });
        expect(await loadResult(storage, id, "fr-FR", NOW + MINUTE + 1)).toEqual(FINISHED.success.result);
        expect(await load(id)).toMatchObject({ status: "success", counts: { succeeded: 4 } });
      });

      it("finishes again when only the answer was lost", async () => {
        const id = await accept(["fr-FR"]);
        const mine = await claim(id, "fr-FR");
        const lossy = failing((what) => what.includes("UPDATE job_locales"), "after");
        await expect(finishLocale(lossy, mine, FINISHED.partial, NOW)).rejects.toThrow("lost");
        const ended = await load(id);
        expect(ended).toMatchObject({ status: "partial", counts: { completed: 4 } });
        await finishLocale(storage, mine, FINISHED.partial, NOW + 5);
        expect(await load(id)).toEqual(ended);
      });

      it("never lets a count go back, or count a text twice", async () => {
        const id = await accept(["fr-FR"]);
        const outcomes = new Map(TEXTS.slice(0, 3).map((text) => [text.id, done("x")]));
        const mine = await saveProgress(storage, await claim(id, "fr-FR"), { outcomes }, { now: NOW, until: NOW + HOUR });
        // The translated texts broke the document, so none of them can be used.
        await finishLocale(storage, mine, { result: resultOf("failed", "STRUCTURE_CHANGED"), succeeded: 0, failed: 4 }, NOW);
        expect(await load(id)).toMatchObject({ status: "failed", counts: { total: 4, completed: 4, succeeded: 3, failed: 1 } });
      });
    });

    describe("cancelling", () => {
      it("ends a job at once when nobody started it", async () => {
        const id = await accept();
        await cancelJob(storage.db, id, NOW + 1);
        const ended = await load(id);
        const errors = [{ code: "CANCELLED", message: CANCELLED_MESSAGE, count: 4 }];
        expect(ended).toMatchObject({
          status: "cancelled",
          counts: { total: 8, completed: 0 },
          endedAt: at(NOW + 1),
          contentExpiresAt: at(NOW + 1 + 7 * DAY),
          locales: { "fr-FR": { status: "cancelled", errors }, "pt-PT": { status: "cancelled", errors } },
        });
        expect(ended).not.toHaveProperty("startedAt", expect.any(String));
        await cancelJob(storage.db, id, NOW + 2);
        expect(await load(id)).toEqual(ended);
        expect(await claimLocale(storage.db, { jobId: id, locale: "fr-FR" }, { now: NOW + 3, until: NOW + 4 })).toBeUndefined();
        expect(await loadResult(storage, id, "fr-FR", NOW + 3)).toBeUndefined();
      });

      it("keeps what is translated, however often it is asked", async () => {
        const id = await accept(["de-DE", "fr-FR", "pt-PT"]);
        await finishLocale(storage, await claim(id, "de-DE"), FINISHED.success, NOW);
        const outcomes = new Map([
          ["a", done("A")],
          ["b", done("B")],
        ]);
        const mine = await saveProgress(storage, await claim(id, "fr-FR"), { outcomes }, { now: NOW, until: NOW + MINUTE });
        await Promise.all([cancelJob(storage.db, id, NOW + 1), cancelJob(storage.db, id, NOW + 1)]);
        await cancelJob(storage.db, id, NOW + 2);
        const stopping = await load(id);
        expect(stopping).toMatchObject({ status: "cancelling", counts: { total: 12, completed: 6, succeeded: 6 } });
        expect(stopping).toMatchObject({ locales: { "fr-FR": { status: "running" }, "pt-PT": { status: "cancelled" } } });
        // The worker learns of it at its next write. Had it died, the next one would when it claims the locale.
        expect((await renewClaim(storage.db, mine, { now: NOW + 3, until: NOW + MINUTE })).job.status).toBe("cancelling");
        const next = await claim(id, "fr-FR", NOW + MINUTE);
        expect(next.job.status).toBe("cancelling");
        expect((await readProgress(storage.files, next, await fingerprintOf(id))).outcomes).toEqual(outcomes);

        expect(await finishLocale(storage, next, FINISHED.cancelled, NOW + MINUTE + 1)).toEqual({ jobEnded: true });
        expect(await load(id)).toMatchObject({
          status: "cancelled",
          counts: { total: 12, completed: 6, succeeded: 6, failed: 0 },
          locales: { "fr-FR": { status: "cancelled", errors: [{ code: "CANCELLED", count: 2 }] } },
        });
        expect(await loadResult(storage, id, "de-DE", NOW + MINUTE + 2)).toEqual(FINISHED.success.result);
        expect(await loadResult(storage, id, "fr-FR", NOW + MINUTE + 2)).toEqual(FINISHED.cancelled.result);
      });

      it("comes too late for a job that is done, or as good as done", async () => {
        const id = await accept(["fr-FR"]);
        const mine = await claim(id, "fr-FR");
        await cancelJob(storage.db, id, NOW);
        await finishLocale(storage, mine, FINISHED.success, NOW + 1);
        const ended = await load(id);
        expect(ended.status).toBe("success");
        await cancelJob(storage.db, id, NOW + 2);
        expect(await load(id)).toEqual(ended);
      });
    });

    describe("saved work of another version", () => {
      it.each([0, 2])("stops only that locale when its progress has version %s, and keeps what can be read", async (version) => {
        const id = await accept();
        await finishLocale(storage, await claim(id, "pt-PT"), FINISHED.success, NOW);
        let mine = await claim(id, "fr-FR");
        for (const name of ["a", "b", "c"])
          mine = await saveProgress(storage, mine, { outcomes: new Map([[name, done(name)]]) }, { now: NOW, until: NOW + HOUR });
        const path = localePath(id, "fr-FR", mine.saved[1] ?? "");
        const other = { ...(JSON.parse((await storage.files.get(path)) ?? "") as object), version, outcomes: "in another shape" };
        await storage.files.put(path, JSON.stringify(other));

        const { outcomes, unreadable } = await readProgress(storage.files, mine, await fingerprintOf(id));
        expect(unreadable).toMatchObject({ reason: "version" });
        expect([...outcomes.keys()]).toEqual(["a", "c"]);
        const result = resultOf("partial", "SAVED_WORK_UNREADABLE", "SAVED_WORK_UNREADABLE");
        await finishLocale(storage, mine, { result, succeeded: 2, failed: 1 }, NOW);
        expect(await load(id)).toMatchObject({
          status: "partial",
          locales: {
            "fr-FR": { status: "partial", errors: [{ code: "SAVED_WORK_UNREADABLE", count: 2 }] },
            "pt-PT": { status: "success" },
          },
        });
        expect(await loadResult(storage, id, "pt-PT", NOW)).toEqual(FINISHED.success.result);
      });

      it("says so when the texts are split another way by now, and when a file is damaged or gone", async () => {
        const id = await accept();
        const progress = { outcomes: new Map([["a", done("A")]]) };
        const mine = await saveProgress(storage, await claim(id, "fr-FR"), progress, { now: NOW, until: NOW + HOUR });
        const split = await fingerprintOf(id, [{ id: "a", text: "Text a Text b" }, ...TEXTS.slice(2)]);
        expect(split).not.toBe(mine.job.fingerprint);
        expect(await readProgress(storage.files, mine, split)).toMatchObject({ outcomes: new Map(), unreadable: { reason: "segments" } });
        // Also when nothing is saved: the job counts the texts of the first split.
        const fresh = await claim(id, "pt-PT");
        expect(await readProgress(storage.files, fresh, split)).toMatchObject({ unreadable: { reason: "segments" } });
        const path = localePath(id, "fr-FR", mine.saved[0] ?? "");
        for (const [body, reason] of [
          ["{", "damaged"],
          ['{"version":1}', "damaged"],
          ["null", "damaged"],
        ] as const) {
          await storage.files.put(path, body);
          expect(await readProgress(storage.files, mine, mine.job.fingerprint)).toMatchObject({ unreadable: { reason } });
        }
        await storage.files.deleteFolder(jobFolder(id));
        expect(await readProgress(storage.files, mine, mine.job.fingerprint)).toMatchObject({ unreadable: { reason: "missing" } });
      });

      it.each([0, 2])("doesn't guess at an input or a result of version %s", async (version) => {
        const id = await accept(["fr-FR"]);
        await finishLocale(storage, await claim(id, "fr-FR"), FINISHED.success, NOW);
        const [row] = await rows("job_locales");
        for (const path of [`${jobFolder(id)}/input.json`, localePath(id, "fr-FR", String(row?.result))]) {
          const saved = JSON.parse((await storage.files.get(path)) ?? "") as object;
          await storage.files.put(path, JSON.stringify({ ...saved, version }));
        }
        await expect(loadInput(storage.files, id)).rejects.toMatchObject({ reason: "version" });
        await expect(loadResult(storage, id, "fr-FR", NOW)).rejects.toMatchObject({ reason: "version" });
        expect((await load(id)).status).toBe("success");
      });
    });

    describe("expiry", () => {
      async function finishedJob(options: Parameters<typeof submission>[0] = {}): Promise<string> {
        const id = await accept(["fr-FR"], options);
        const progress = { outcomes: new Map([["a", done("A")]]) };
        const mine = await saveProgress(storage, await claim(id, "fr-FR"), progress, { now: NOW, until: NOW + HOUR });
        await finishLocale(storage, mine, FINISHED.success, NOW);
        return id;
      }
      const filesOf = async (id: string): Promise<(string | null)[]> => {
        const [row] = await storage.db.all("SELECT progress, result FROM job_locales WHERE job_id = ?", [id]);
        const names = [...(JSON.parse(String(row?.progress)) as string[]), String(row?.result)];
        return Promise.all(
          [`${jobFolder(id)}/input.json`, ...names.map((name) => localePath(id, "fr-FR", name))].map((path) => storage.files.get(path)),
        );
      };

      it("deletes texts when their time is up, twice without harm, and keeps the job and every other file", async () => {
        const [id, longer] = [await finishedJob(), await finishedJob({ contentMs: 30 * DAY })];
        const others = ["bundles/bookshop/default/1-x.json", `jobs/${id}-other/input.json`, `translations/${id}/fr-FR.json`];
        for (const path of others) await storage.files.put(path, "kept");
        await sweepJobs(storage, { now: NOW + 7 * DAY - 1, limit: 10 });
        expect(await filesOf(id)).toEqual([expect.any(String), expect.any(String), expect.any(String)]);
        const job = await load(id, NOW + 7 * DAY - 1);
        expect(job).toMatchObject({ contentExpired: false });

        const due = NOW + 7 * DAY;
        // Out of reach from the first moment, before anything is deleted.
        expect(await load(id, due)).toEqual({ ...job, contentExpired: true });
        expect(await loadResult(storage, id, "fr-FR", due)).toBeUndefined();
        await Promise.all([1, 2].map(() => sweepJobs(storage, { now: due, limit: 10 })));
        await sweepJobs(storage, { now: due, limit: 10 });
        expect(await filesOf(id)).toEqual([null, null, null]);
        expect(await load(id, due)).toEqual({ ...job, contentExpired: true });
        expect(await Promise.all(others.map((path) => storage.files.get(path)))).toEqual(["kept", "kept", "kept"]);
        expect(await load(longer, due)).toMatchObject({ contentExpired: false, contentExpiresAt: at(NOW + 30 * DAY) });
        expect(await loadResult(storage, longer, "fr-FR", due)).toEqual(FINISHED.success.result);
      });

      it("goes on after a stop halfway, and one job that fails doesn't stop the others", async () => {
        const ids = [await finishedJob(), await finishedJob()];
        const due = NOW + 7 * DAY;
        await expect(
          sweepJobs(
            failing((what) => what.startsWith("delete "), "after"),
            { now: due, limit: 10 },
          ),
        ).rejects.toThrow("lost");
        expect((await rows("jobs")).map((row) => row.content_deleted).sort()).toEqual([1, 2]);
        await sweepJobs(storage, { now: due, limit: 10 });
        for (const id of ids) expect(await filesOf(id)).toEqual([null, null, null]);
        expect((await rows("jobs")).map((row) => row.content_deleted)).toEqual([2, 2]);
      });

      it("deletes at most as many at once as it is told", async () => {
        for (let i = 0; i < 3; i++) await finishedJob();
        await sweepJobs(storage, { now: NOW + 7 * DAY, limit: 2 });
        expect((await rows("jobs")).filter((row) => row.content_deleted === 2)).toHaveLength(2);
      });

      it("deletes texts early only when the job is over", async () => {
        const [open, over] = [await accept(["fr-FR"]), await finishedJob()];
        expect(await deleteJobContent(storage, open, NOW)).toBe(false);
        expect(await deleteJobContent(storage, "none", NOW)).toBe(false);
        expect(await loadInput(storage.files, open)).toBeDefined();
        for (let i = 0; i < 2; i++) expect(await deleteJobContent(storage, over, NOW + 5 + i)).toBe(true);
        expect(await filesOf(over)).toEqual([null, null, null]);
        expect(await load(over, NOW + 6)).toMatchObject({ status: "success", contentExpired: true, contentExpiresAt: at(NOW + 5) });
      });

      it.each(["early", "by a sweep"])("gives no result, and no error, to a reader whose texts are deleted meanwhile: %s", async (how) => {
        const id = await finishedJob();
        const last = NOW + 7 * DAY - 1;
        const remove = () => (how === "early" ? deleteJobContent(storage, id, last) : sweepJobs(storage, { now: last + 1, limit: 10 }));
        // Between the reader's row and its file, with the clock of just before the end.
        const files = { ...storage.files, get: (key: string) => remove().then(() => storage.files.get(key)) };
        expect(await loadResult({ db: storage.db, files }, id, "fr-FR", last)).toBeUndefined();
        expect(await loadResult(storage, id, "fr-FR", last)).toBeUndefined();
        expect(await load(id, last)).toMatchObject({ contentExpired: true });
      });

      it("forgets the job later, with a file that a late worker left", async () => {
        const id = await finishedJob();
        await sweepJobs(storage, { now: NOW + 7 * DAY, limit: 10 });
        const late = localePath(id, "fr-FR", "late");
        await storage.files.put(late, "x");
        await sweepJobs(storage, { now: NOW + 30 * DAY - 1, limit: 10 });
        expect(await loadJob(storage.db, id, NOW + 30 * DAY - 1)).toBeDefined();
        expect(await loadJob(storage.db, id, NOW + 30 * DAY)).toBeUndefined();
        await sweepJobs(storage, { now: NOW + 30 * DAY, limit: 10 });
        expect([await rows("jobs"), await rows("job_locales"), await storage.files.get(late)]).toEqual([[], [], null]);
      });

      it("never keeps a job shorter than its texts", async () => {
        const id = await finishedJob({ limits: jobLimits({ metadataMs: DAY }) });
        expect(await load(id)).toMatchObject({ contentExpiresAt: at(NOW + 7 * DAY), metadataExpiresAt: at(NOW + 7 * DAY) });
      });
    });

    it("lists the newest first, by any filter, one page after another", async () => {
      const make = async (n: number, place: object, options: Parameters<typeof submission>[0] = {}) =>
        (await acceptJob(storage, await submission({ body: request(["fr-FR"]), ...options }, place), NOW + n)).id;
      const ids = [
        await make(0, {}),
        await make(1, { source: "blog" }),
        await make(2, { project: "library" }, { owner: "inger@example.com" }),
        await make(3, {}, { owner: "inger@example.com" }),
        await make(3, {}),
      ];
      await cancelJob(storage.db, ids[1] ?? "", NOW + 5);
      const list = async (filter: Partial<Parameters<typeof listJobs>[1]>, now = NOW + 5) =>
        (await listJobs(storage.db, { limit: 10, ...filter }, now)).jobs.map(({ id }) => ids.indexOf(id));
      const sorted = async (filter: Parameters<typeof list>[0]) => (await list(filter)).sort();
      expect((await list({})).slice(2)).toEqual([2, 1, 0]);
      expect(await sorted({ in: { project: "bookshop" } })).toEqual([0, 1, 3, 4]);
      expect(await sorted({ in: { project: "bookshop", source: "default" } })).toEqual([0, 3, 4]);
      expect(await sorted({ in: { project: "bookshop" }, status: "queued" })).toEqual([0, 3, 4]);
      expect(await sorted({ status: "cancelled" })).toEqual([1]);
      expect(await sorted({ owner: "inger@example.com" })).toEqual([2, 3]);
      expect(await sorted({ owner: "inger@example.com", in: { project: "library" } })).toEqual([2]);
      expect(await sorted({ createdAfter: NOW + 2 })).toEqual([3, 4]);
      expect(await list({ in: { project: "none" } })).toEqual([]);

      const inPages = async (limit: number, now = NOW + 5): Promise<number[]> => {
        const seen: number[] = [];
        let after: Parameters<typeof listJobs>[1]["after"];
        do {
          const { jobs, next } = await listJobs(storage.db, { limit, after, createdAfter: NOW }, now);
          seen.push(...jobs.map(({ id }) => ids.indexOf(id)));
          after = next;
        } while (after);
        return seen;
      };
      const pages = await inPages(2);
      expect(pages.slice(2)).toEqual([2, 1]);
      expect(new Set(pages).size).toBe(4);
      const { locales: _locales, ...summary } = await load(ids[1] ?? "", NOW + 5);
      expect((await listJobs(storage.db, { limit: 10, status: "cancelled" }, NOW + 5)).jobs).toEqual([summary]);
      expect(await list({ status: "cancelled" }, NOW + 5 + 30 * DAY)).toEqual([]);
      // A page of which every job is over by now isn't the last one.
      for (const id of ids.slice(2)) await cancelJob(storage.db, id, NOW + 4);
      expect(await inPages(1, NOW + 4 + 30 * DAY)).toEqual([1]);
    });

    it("keeps one row for each locale, however many texts there are", async () => {
      const texts = Array.from({ length: 500 }, (_, i) => ({ id: `t${i}`, text: `Text ${i}` }));
      const id = await accept(["fr-FR"], { texts });
      const outcomes = new Map(texts.map((text) => [text.id, i18n(text.text)]));
      await saveProgress(storage, await claim(id, "fr-FR"), { outcomes }, { now: NOW, until: NOW + 1 });
      const [stored, locales] = [await rows("jobs"), await rows("job_locales")];
      expect([stored.length, locales.length]).toEqual([1, 1]);
      expect(JSON.stringify([stored, locales]).length).toBeLessThan(2000);
      expect((await load(id)).counts).toMatchObject({ total: 500, succeeded: 500 });
    });
  });
}

const i18n = (text: string): TranslationOutcome => done(`[${text}]`);
