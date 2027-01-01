// Web APIs only: tests/job-failures.test.ts runs this with SQLite and files, and tests/workerd/job-failures.test.ts with D1 and R2.
import type { TranslationOutcome } from "@cloudflare/polystella-core";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";

import type { JobResult } from "../../src/jobs/contract.js";
import { type JobInput, inputPath, jobFolder, localePath, segmentsFingerprint } from "../../src/jobs/files.js";
import { type JobLimits, jobLimits } from "../../src/jobs/limits.js";
import {
  ClaimLostError,
  type JobStorage,
  type JobSubmission,
  type LocaleClaim,
  acceptJob,
  cancelJob,
  claimLocale,
  deleteJobContent,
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
import { randomFrom } from "../fixtures.js";

// These make hundreds of storage calls, which a busy machine does not finish in the default 5 seconds.
const SLOW = 30_000;
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const NOW = Date.parse("2027-01-31T09:30:00.000Z");
const ENDED = NOW + 10;
const CONTENT_DUE = ENDED + 7 * DAY;
const METADATA_DUE = ENDED + 30 * DAY;
const TEXTS = ["a", "b", "c", "d"].map((id) => ({ id, text: `Text ${id}` }));

type Texts = readonly { id: string; text: string }[];

const done = (translation: string): TranslationOutcome => ({ status: "translated", translation, modelId: "alpha", attempts: 1 });
const broken: TranslationOutcome = { status: "failed", codes: ["MARKUP_MISMATCH"], reasons: ["lost a link"], attempts: 3 };

const usage = { calls: 1, inputTokens: 10, cachedInputTokens: 0, outputTokens: 5, reasoningTokens: 0, complete: true };
const resultWith = (fields: Partial<JobResult> = {}): JobResult => ({
  status: "success",
  content: "Bonjour",
  modelsUsed: ["alpha"],
  warnings: [],
  errors: [],
  usage,
  cache: { hits: 0, misses: 4, bypassed: 0 },
  ...fields,
});
const SUCCESS = { result: resultWith(), succeeded: 4, failed: 0 };

interface Submit {
  key?: string;
  locales?: string[];
  content?: string | object;
  texts?: Texts;
  owner?: string;
  limits?: JobLimits;
  contentMs?: number;
}

async function submission({ key, locales = ["fr-FR"], content = "Hello", owner = "service-account:ci", ...rest }: Submit = {}) {
  const request: JobInput["request"] = { content, targetLocales: locales, cache: "default" };
  const given: JobSubmission = {
    owner,
    credential: "key-1",
    key: key === undefined ? undefined : await hashKey(owner, "jobs", key, request),
    input: {
      request,
      settings: {
        project: "bookshop",
        source: "default",
        sourceLocale: "en-US",
        format: "text",
        fields: [],
        messageSyntax: "polystella",
        release: null,
        models: Object.fromEntries(locales.map((locale) => [locale, { chain: ["alpha"] }])),
      },
    },
    texts: TEXTS,
    limits: jobLimits(),
    ...rest,
  };
  return given;
}

/** Runs every database and file call of `storage` through `around`. */
function through({ db, files }: JobStorage, around: <T>(call: () => Promise<T>) => Promise<T>): JobStorage {
  return {
    db: {
      all: (sql, params) => around(() => db.all(sql, params)),
      batch: (statements) => around(() => db.batch(statements)),
    },
    files: {
      get: (key) => around(() => files.get(key)),
      put: (key, body) => around(() => files.put(key, body)),
      deleteFolder: (folder) => around(() => files.deleteFolder(folder)),
    },
  };
}

async function callsOf(storage: JobStorage, work: (s: JobStorage) => Promise<unknown>): Promise<number> {
  let calls = 0;
  await work(
    through(storage, (call) => {
      calls++;
      return call();
    }),
  );
  return calls;
}

/** `a` runs up to its call `i`, then `b` up to its call `k`, then the rest of `a`, then the rest of `b`. Also says how many each made. */
async function interleave<A, B>(
  host: () => JobStorage,
  a: (s: JobStorage) => Promise<A>,
  b: (s: JobStorage) => Promise<B>,
  i: number,
  k: number,
): Promise<{ results: [PromiseSettledResult<A>, PromiseSettledResult<B>]; calls: [a: number, b: number] }> {
  let release = (): void => {};
  let reached = (): void => {};
  const released = new Promise<void>((resolve) => (release = resolve));
  const paused = new Promise<void>((resolve) => (reached = resolve));
  let made = 0;
  const first = Promise.allSettled([
    a(
      through(host(), async (call) => {
        if (made++ === i) {
          reached();
          await released;
        }
        return call();
      }),
    ),
  ]);
  await Promise.race([paused, first]);
  const resume = async (): Promise<void> => {
    release();
    await first;
  };
  let other = 0;
  const [second] = await Promise.allSettled([
    b(
      through(host(), async (call) => {
        if (other++ === k) await resume();
        return call();
      }),
    ),
  ]);
  await resume();
  return { results: [(await first)[0], second], calls: [made, other] };
}

function valueOf<T>(settled: PromiseSettledResult<T>): T {
  if (settled.status === "rejected") throw settled.reason;
  return settled.value;
}

export function defineJobFailureScenario(host: () => JobStorage, where: string, { runs }: { runs: number }): void {
  describe(`background jobs that go wrong ${where}`, () => {
    let storage: JobStorage;
    /** Every file that was written through `storage`, so a test can ask which are still there. */
    const written = new Set<string>();

    const reset = async (): Promise<void> => {
      await storage.db.batch(["jobs", "job_locales", "job_uploads"].map((table) => ({ sql: `DELETE FROM ${table}` })));
      written.clear();
    };
    const tracked = (): JobStorage => {
      const real = host();
      return {
        db: real.db,
        files: {
          ...real.files,
          put: (key, body) => {
            written.add(key);
            return real.files.put(key, body);
          },
        },
      };
    };

    beforeAll(async () => {
      storage = tracked();
      await migrate(storage.db);
    });
    beforeEach(reset);

    const accept = async (options: Submit = {}, now = NOW) => (await acceptJob(storage, await submission(options), now)).id;
    /** As a worker gets it: from the texts and the job's input. */
    const fingerprintOf = async (id: string, texts = TEXTS) => segmentsFingerprint(texts, (await loadInput(storage.files, id)).salt);
    const claim = async (jobId: string, locale = "fr-FR", now = NOW, until = now + HOUR): Promise<LocaleClaim> => {
      const claimed = await claimLocale(storage.db, { jobId, locale }, { now, until });
      if (!claimed) throw new Error(`${locale} is not free`);
      return claimed;
    };
    const save = (mine: LocaleClaim, id: string, translation = id) =>
      saveProgress(storage, mine, { outcomes: new Map([[id, done(translation)]]) }, { now: NOW, until: NOW + HOUR });
    const load = async (id: string, now = ENDED) => {
      const job = await loadJob(storage.db, id, now);
      if (!job) throw new Error("There is no such job");
      return job;
    };
    const stillThere = async (): Promise<[string, string][]> => {
      const found = await Promise.all([...written].map(async (key) => [key, await storage.files.get(key)] as const));
      return found.filter((file): file is [string, string] => file[1] !== null).sort();
    };
    /** A job with saved progress in one locale and a result, over since `ENDED`. */
    const finished = async (options: Submit = {}): Promise<string> => {
      const id = await accept(options);
      await finishLocale(storage, await save(await claim(id), "a"), SUCCESS, ENDED);
      return id;
    };

    /**
     * Rows and files, without what is random: a job's id becomes its place in the order the jobs were made in, a file's name what
     * the file holds, and every other hash and salt the same word.
     */
    async function everything(): Promise<string[]> {
      const jobs = await storage.db.all("SELECT * FROM jobs ORDER BY created_at, id");
      const files = await stillThere();
      const rows = [
        ...jobs,
        ...(await storage.db.all("SELECT * FROM job_locales")),
        ...(await storage.db.all("SELECT * FROM job_uploads")),
        ...files,
      ];
      const known = [
        ...jobs.map((job, n) => [String(job.id), `job-${n}`] as const),
        ...files.flatMap(([key, body]) => (key.match(/[0-9a-f]{64}/) ?? []).map((name) => [name, `file ${body}`] as const)),
      ];
      return rows
        .map((row) => known.reduce((line, [random, name]) => line.replaceAll(random, name), JSON.stringify(row)))
        .map((line) => line.replace(/[0-9a-f]{64}|[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}/g, "random"))
        .sort();
    }

    type Run = (s: JobStorage) => Promise<unknown>;
    interface Operation {
      /** Prepares the job and gives the call that will be disturbed. */
      setup: () => Promise<Run>;
      /** What happens later in any installation. */
      settle?: () => Promise<void>;
    }
    const operations: [string, Operation][] = [
      [
        "accept with a key",
        {
          setup: async () => {
            const given = await submission({ key: "order-1" });
            return (s) => acceptJob(s, given, NOW);
          },
          settle: () => sweepJobs(storage, { now: NOW + 2 * DAY, limit: 10 }),
        },
      ],
      [
        "save progress",
        {
          setup: async () => {
            const mine = await save(await claim(await accept()), "a");
            const progress = { outcomes: new Map([["b", broken]]), state: { calls: 2 } };
            return (s) => saveProgress(s, mine, progress, { now: NOW, until: NOW + HOUR });
          },
        },
      ],
      [
        "finish the last locale",
        {
          setup: async () => {
            const mine = await claim(await accept());
            return (s) => finishLocale(s, mine, SUCCESS, ENDED);
          },
        },
      ],
      [
        "finish a locale of a cancelled job",
        {
          setup: async () => {
            const id = await accept({ locales: ["fr-FR", "pt-PT"] });
            const mine = await save(await claim(id), "a");
            await cancelJob(storage.db, id, NOW + 1);
            const error = { code: "CANCELLED" as const, message: "stopped", segment: "1" };
            const result = resultWith({ status: "partial", errors: [error, error, error] });
            return (s) => finishLocale(s, mine, { result, succeeded: 1, failed: 0 }, ENDED);
          },
        },
      ],
      [
        "cancel a job with a locale at work and one that waits",
        {
          setup: async () => {
            const id = await accept({ locales: ["fr-FR", "pt-PT"] });
            await claim(id);
            return (s) => cancelJob(s.db, id, ENDED);
          },
        },
      ],
      [
        "delete a job's content",
        {
          setup: async () => {
            const id = await finished();
            return (s) => deleteJobContent(s, id, ENDED + 1);
          },
        },
      ],
      [
        "sweep expired content, abandoned uploads and forgotten jobs",
        {
          setup: async () => {
            await finished();
            await finished({ contentMs: 30 * DAY });
            // An accept that stopped after its file was written, so only the upload's row knows of the file.
            const files: JobStorage["files"] = {
              ...storage.files,
              put: async (key, body) => {
                await storage.files.put(key, body);
                throw new Error("the process stopped");
              },
            };
            await expect(acceptJob({ db: storage.db, files }, await submission(), NOW)).rejects.toThrow("the process stopped");
            return (s) => sweepJobs(s, { now: METADATA_DUE, limit: 10 });
          },
          settle: () => sweepJobs(storage, { now: METADATA_DUE, limit: 10 }),
        },
      ],
    ];

    it.each(operations)(
      "ends the same after a failure at any storage call and the same call again: %s",
      async (_, operation) => {
        const calls = await callsOf(storage, await operation.setup());
        await operation.settle?.();
        const expected = await everything();
        expect(calls).toBeGreaterThan(0);

        for (let at = 0; at < calls; at++) {
          for (const moment of ["before", "after"] as const) {
            await reset();
            const run = await operation.setup();
            let made = 0;
            await run(
              through(storage, async (call) => {
                const fails = made++ === at;
                if (fails && moment === "before") throw new Error("storage failed");
                const answer = await call();
                if (fails) throw new Error("the answer was lost");
                return answer;
              }),
            ).catch(() => {});
            await run(storage);
            await operation.settle?.();
            expect(await everything(), `failure ${moment} call ${at}`).toEqual(expected);
          }
        }
      },
      SLOW,
    );

    interface Pair {
      a: Run;
      b: Run;
      check: (a: PromiseSettledResult<unknown>, b: PromiseSettledResult<unknown>) => Promise<void>;
    }
    const pairs: [string, () => Promise<Pair>][] = [
      [
        "two submissions with one key",
        async () => {
          const given = await submission({ key: "order-1" });
          return {
            a: (s) => acceptJob(s, given, NOW),
            b: (s) => acceptJob(s, given, NOW),
            check: async (a, b) => {
              const answers = [valueOf(a), valueOf(b)] as { id: string; isNew: boolean }[];
              expect(new Set(answers.map(({ id }) => id)).size).toBe(1);
              expect(answers.map(({ isNew }) => isNew).sort()).toEqual([false, true]);
              await sweepJobs(storage, { now: NOW + 2 * DAY, limit: 10 });
              expect((await stillThere()).map(([key]) => key)).toEqual([inputPath(answers[0]?.id ?? "")]);
            },
          };
        },
      ],
      [
        "an accept and the sweep for abandoned uploads",
        async () => {
          const given = await submission({ key: "order-1" });
          return {
            a: (s) => acceptJob(s, given, NOW),
            b: (s) => sweepJobs(s, { now: NOW + 2 * DAY, limit: 10 }),
            check: async (a, b) => {
              valueOf(b);
              const jobs = await storage.db.all("SELECT id FROM jobs");
              if (a.status === "fulfilled")
                expect(await loadInput(storage.files, String(jobs[0]?.id))).toEqual({ ...given.input, salt: expect.any(String) });
              else expect(jobs).toEqual([]);
              await sweepJobs(storage, { now: NOW + 4 * DAY, limit: 10 });
              expect(await stillThere()).toHaveLength(jobs.length);
              expect(await storage.db.all("SELECT * FROM job_uploads")).toEqual([]);
            },
          };
        },
      ],
      [
        "the last two finishes",
        async () => {
          const id = await accept({ locales: ["fr-FR", "pt-PT"] });
          const [french, portuguese] = [await claim(id), await claim(id, "pt-PT")];
          return {
            a: (s) => finishLocale(s, french, SUCCESS, ENDED),
            b: (s) => finishLocale(s, portuguese, SUCCESS, ENDED),
            check: async (a, b) => {
              expect([valueOf(a), valueOf(b)].filter((answer) => (answer as { jobEnded: boolean }).jobEnded)).toHaveLength(1);
              expect(await load(id)).toMatchObject({ status: "success", counts: { total: 8, completed: 8, succeeded: 8 } });
            },
          };
        },
      ],
      [
        "one finish sent twice at once",
        async () => {
          const id = await accept();
          const mine = await claim(id);
          return {
            a: (s) => finishLocale(s, mine, SUCCESS, ENDED),
            b: (s) => finishLocale(s, mine, SUCCESS, ENDED),
            check: async (a, b) => {
              expect([valueOf(a), valueOf(b)].filter((answer) => (answer as { jobEnded: boolean }).jobEnded)).toHaveLength(1);
              expect((await load(id)).counts).toMatchObject({ total: 4, succeeded: 4 });
            },
          };
        },
      ],
      [
        "one save sent twice at once",
        async () => {
          const id = await accept();
          const mine = await claim(id);
          const run: Run = (s) => saveProgress(s, mine, { outcomes: new Map([["a", done("A")]]) }, { now: NOW, until: NOW + HOUR });
          return {
            a: run,
            b: run,
            check: async (a, b) => {
              expect(valueOf(a)).toEqual(valueOf(b));
              expect((await load(id)).counts.succeeded).toBe(1);
            },
          };
        },
      ],
      [
        "a finish and a cancel",
        async () => {
          const id = await accept();
          const mine = await claim(id);
          return {
            a: (s) => finishLocale(s, mine, SUCCESS, ENDED),
            b: (s) => cancelJob(s.db, id, ENDED),
            check: async (a, b) => {
              valueOf(b);
              expect(valueOf(a)).toEqual({ jobEnded: true });
              expect((await load(id)).status).toBe("success");
              expect(await loadResult(storage, id, "fr-FR", ENDED)).toEqual(SUCCESS.result);
            },
          };
        },
      ],
      [
        "a claim and a cancel",
        async () => {
          const id = await accept();
          return {
            a: (s) => claimLocale(s.db, { jobId: id, locale: "fr-FR" }, { now: NOW, until: NOW + HOUR }),
            b: (s) => cancelJob(s.db, id, ENDED),
            check: async (a, b) => {
              valueOf(b);
              const job = await load(id);
              if (valueOf(a) === undefined)
                expect(job).toMatchObject({ status: "cancelled", locales: { "fr-FR": { status: "cancelled" } } });
              else expect(job).toMatchObject({ status: "cancelling", locales: { "fr-FR": { status: "running" } } });
            },
          };
        },
      ],
      [
        "forgetting a job and a new one with its key",
        async () => {
          const old = await finished({ key: "order-1" });
          const given = await submission({ key: "order-1" });
          return {
            a: (s) => sweepJobs(s, { now: METADATA_DUE, limit: 10 }),
            b: (s) => acceptJob(s, given, METADATA_DUE),
            check: async (a, b) => {
              valueOf(a);
              const { id, isNew } = valueOf(b) as { id: string; isNew: boolean };
              expect({ isNew, sameAsOld: id === old }).toEqual({ isNew: true, sameAsOld: false });
              await sweepJobs(storage, { now: METADATA_DUE, limit: 10 });
              expect(await storage.db.all("SELECT id FROM jobs")).toEqual([{ id }]);
              expect(await loadInput(storage.files, id)).toEqual({ ...given.input, salt: expect.any(String) });
              expect((await stillThere()).map(([key]) => key)).toEqual([inputPath(id)]);
            },
          };
        },
      ],
      ...(["another sweep", "an early deletion"] as const).map((other): [string, () => Promise<Pair>] => [
        `a sweep and ${other}`,
        async () => {
          const [id] = [await finished(), await finished()];
          const sweep: Run = (s) => sweepJobs(s, { now: CONTENT_DUE, limit: 10 });
          return {
            a: sweep,
            b: other === "another sweep" ? sweep : (s) => deleteJobContent(s, id, CONTENT_DUE),
            check: async (a, b) => {
              valueOf(a);
              valueOf(b);
              expect(await stillThere()).toEqual([]);
              expect(await load(id, CONTENT_DUE)).toMatchObject({ status: "success", contentExpired: true });
            },
          };
        },
      ]),
    ];

    it.each(pairs)(
      "holds however the storage calls of the two fall: %s",
      async (_, pair) => {
        // How many calls one makes depends on what the other did before, so each order says itself whether there is one more.
        for (let i = 0, callsA = 0; i <= callsA; i++) {
          for (let k = 0, callsB = 0; k <= callsB; k++) {
            await reset();
            const { a, b, check } = await pair();
            const { results, calls } = await interleave(tracked, a, b, i, k);
            [callsA, callsB] = [Math.max(callsA, calls[0]), calls[1]];
            await check(...results).catch((error: unknown) => {
              throw new Error(`with call ${i} of the first and ${k} of the second`, { cause: error });
            });
          }
        }
      },
      SLOW,
    );

    it(
      "agrees with a simple model through random claims, late workers, lost answers and cancels",
      async () => {
        const locales = ["de-DE", "fr-FR", "zh-Hant-TW"];
        interface Model {
          epoch: number;
          until: number;
          ended?: "success" | "partial" | "failed" | "cancelled";
          saved: Map<string, TranslationOutcome>;
          counts?: { succeeded: number; failed: number };
          result?: JobResult;
          finish?: { claim: LocaleClaim; given: typeof SUCCESS };
        }

        for (let seed = 1; seed <= runs; seed++) {
          const random = randomFrom(seed * 104_729);
          const pick = <T>(items: readonly T[]): T => items[random(items.length)] as T;
          await reset();
          const id = await accept({ locales });
          const fingerprint = await fingerprintOf(id);
          const model = new Map(locales.map((locale): [string, Model] => [locale, { epoch: 0, until: NOW, saved: new Map() }]));
          const modelOf = (locale: string) => model.get(locale) as Model;
          const claims = new Map<string, LocaleClaim>();
          const keep = (claimed: LocaleClaim) => claims.set(`${claimed.locale} ${claimed.epoch}`, claimed);
          let now = NOW;
          let asked = false;
          let endedAt: number | undefined;
          const isOver = () => [...model.values()].every((m) => m.ended);
          const holds = (mine: LocaleClaim) => {
            const m = modelOf(mine.locale);
            return !m.ended && mine.epoch === m.epoch && now < m.until;
          };

          const claimStep = async (locale: string) => {
            const m = modelOf(locale);
            const until = now + (1 + random(20)) * MINUTE;
            const claimed = await claimLocale(storage.db, { jobId: id, locale }, { now, until });
            expect(claimed !== undefined).toBe(!m.ended && m.until <= now);
            if (!claimed) return;
            Object.assign(m, { epoch: m.epoch + 1, until });
            expect(claimed).toMatchObject({ epoch: m.epoch, job: { status: asked ? "cancelling" : "running" } });
            expect(await readProgress(storage.files, claimed, fingerprint)).toEqual({
              outcomes: m.saved,
              state: m.saved.size || undefined,
            });
            keep(claimed);
          };
          const saveStep = async (mine: LocaleClaim) => {
            const m = modelOf(mine.locale);
            const fresh = TEXTS.filter((text) => !m.saved.has(text.id)).slice(0, 1 + random(2));
            if (fresh.length === 0) return;
            const outcomes = new Map(fresh.map((text) => [text.id, random(4) ? done(`${mine.locale} ${text.id}`) : broken]));
            const until = now + (1 + random(20)) * MINUTE;
            const state = m.saved.size + outcomes.size;
            const send = () => saveProgress(storage, mine, { outcomes, state }, { now, until });
            if (!holds(mine)) return void (await expect(send()).rejects.toThrow(ClaimLostError));
            const next = await send();
            if (random(3) === 0) expect(await send()).toEqual(next);
            for (const [text, outcome] of outcomes) m.saved.set(text, outcome);
            m.until = until;
            keep(next);
          };
          const finishStep = async (mine: LocaleClaim) => {
            const m = modelOf(mine.locale);
            if (m.ended) return;
            const rest = TEXTS.filter((text) => !m.saved.has(text.id));
            const stops = asked && random(2) === 0;
            const added = stops ? [] : rest.map(() => random(5) > 0);
            const succeeded = [...m.saved.values()].filter((o) => o.status === "translated").length + added.filter(Boolean).length;
            const failed = m.saved.size + added.length - succeeded;
            const status = succeeded === TEXTS.length ? "success" : succeeded > 0 ? "partial" : "failed";
            const errors = [
              ...Array.from({ length: failed }, () => ({ code: "MARKUP_MISMATCH" as const, message: "lost", segment: "1" })),
              ...(stops ? rest : []).map(() => ({ code: "CANCELLED" as const, message: "stopped", segment: "1" })),
            ];
            const result = resultWith({ status, errors, content: `${mine.locale} ${seed}` });
            const given = { result, succeeded, failed };
            if (!holds(mine)) return void (await expect(finishLocale(storage, mine, given, now)).rejects.toThrow(ClaimLostError));
            m.ended = stops && rest.length > 0 ? "cancelled" : status;
            Object.assign(m, { counts: { succeeded, failed }, result, finish: { claim: mine, given } });
            expect(await finishLocale(storage, mine, given, now)).toEqual({ jobEnded: isOver() });
            if (isOver()) endedAt = now;
          };
          const cancelStep = async () => {
            await cancelJob(storage.db, id, now);
            if (isOver() || asked) return;
            asked = true;
            for (const m of model.values()) if (m.epoch === 0) m.ended = "cancelled";
            if (isOver()) endedAt = now;
          };

          const agrees = async (step: string) => {
            const job = await load(id, now);
            const ends = locales.map((locale) => modelOf(locale).ended);
            const overall = ends.includes("cancelled") ? "cancelled" : ends.every((end) => end === ends[0]) ? ends[0] : "partial";
            const started = [...model.values()].some((m) => m.epoch > 0);
            const expected = locales.map((locale) => {
              const m = modelOf(locale);
              const translated = [...m.saved.values()].filter((o) => o.status === "translated").length;
              const { succeeded, failed } = m.counts ?? { succeeded: translated, failed: m.saved.size - translated };
              const counts = { total: TEXTS.length, completed: succeeded + failed, succeeded, failed };
              return [locale, { status: m.ended ?? (m.epoch > 0 ? "running" : "queued"), counts }] as const;
            });
            const sum = (name: "total" | "completed" | "succeeded" | "failed") => expected.reduce((all, [, l]) => all + l.counts[name], 0);
            expect(job, `seed ${seed}, ${step}`).toMatchObject({
              status: isOver() ? overall : asked ? "cancelling" : started ? "running" : "queued",
              counts: { total: sum("total"), completed: sum("completed"), succeeded: sum("succeeded"), failed: sum("failed") },
              locales: Object.fromEntries(expected),
            });
            expect(job.endedAt, `seed ${seed}, ${step}`).toBe(endedAt === undefined ? undefined : new Date(endedAt).toISOString());
          };

          for (let step = 0; step < 50; step++) {
            now += pick([0, 0, 1, 3, 9]) * MINUTE;
            // Often exactly at the end of a claim, or shortly before it.
            const end = modelOf(pick(locales)).until - random(2) * MINUTE;
            if (random(5) === 0 && end > now) now = end;
            const mine = claims.size > 0 ? pick([...claims.values()]) : undefined;
            const action = pick(["claim", "claim", "renew", "save", "save", "save", "finish", "repeat", "cancel"] as const);
            if (action === "claim") await claimStep(pick(locales));
            else if (action === "cancel") {
              if (step > 10 || random(4) === 0) await cancelStep();
            } else if (action === "repeat") {
              const made = [...model.values()].flatMap((m) => m.finish ?? []);
              if (made.length === 0) continue;
              const { claim: by, given } = pick(made);
              expect(await finishLocale(storage, by, given, now)).toEqual({ jobEnded: false });
            } else if (!mine) continue;
            else if (action === "save") await saveStep(mine);
            else if (action === "finish") await finishStep(mine);
            else {
              const until = now + random(20) * MINUTE;
              const renewed = renewClaim(storage.db, mine, { now, until });
              if (!holds(mine)) await expect(renewed).rejects.toThrow(ClaimLostError);
              else {
                keep(await renewed);
                modelOf(mine.locale).until = until;
              }
            }
            await agrees(`step ${step} (${action})`);
          }

          for (const locale of locales) {
            const m = modelOf(locale);
            if (m.ended) continue;
            now = Math.max(now, m.until);
            await claimStep(locale);
            await finishStep(claims.get(`${locale} ${m.epoch}`) as LocaleClaim);
          }
          await agrees("the end");
          expect(endedAt).toBeDefined();
          for (const locale of locales) expect(await loadResult(storage, id, locale, now)).toEqual(modelOf(locale).result);
        }
      },
      SLOW,
    );

    it(
      "gives back unusual texts and 50 locales as they were",
      async () => {
        const locales = [
          "zh-Hant-TW",
          "sr-Latn-RS",
          "es-419",
          // Without those that are another name of a region, such as fr-DD.
          ...Array.from({ length: 99 }, (_, i) => `fr-${String.fromCharCode(65 + Math.floor(i / 26), 65 + (i % 26))}`)
            .filter((tag) => Intl.getCanonicalLocales(tag)[0] === tag)
            .slice(0, 47),
        ];
        const odd = ["__proto__", "constructor", 'say "hi" \\ {x}', "👩🏽‍🚀 ｆ", "line\u2028next\u2029", "half \ud800", "\u0000"];
        const content = Object.fromEntries(odd.map((text) => [text, text])) as object;
        const texts = odd.map((text) => ({ id: text, text }));
        const given = await submission({ key: 'käy "1" 👍', locales, content, texts });
        const { id } = await acceptJob(storage, given, NOW);
        expect(JSON.stringify((await loadInput(storage.files, id)).request)).toBe(JSON.stringify(given.input.request));

        const outcomes = new Map(odd.map((text) => [text, done(text)]));
        const state = { [odd[2] as string]: odd };
        const saved = await saveProgress(storage, await claim(id, "zh-Hant-TW"), { outcomes, state }, { now: NOW, until: NOW + HOUR });
        expect(await readProgress(storage.files, saved, await fingerprintOf(id, texts))).toEqual({ outcomes, state });

        const result = resultWith({ content });
        const whole = { result, succeeded: odd.length, failed: 0 };
        let ends = Number((await finishLocale(storage, saved, whole, ENDED)).jobEnded);
        for (const locale of locales.slice(1))
          ends += Number((await finishLocale(storage, await claim(id, locale), whole, ENDED)).jobEnded);
        expect(ends).toBe(1);
        const job = await load(id);
        expect(job.targetLocales).toEqual(locales);
        expect(job.counts).toEqual({ total: 350, completed: 350, succeeded: 350, failed: 0 });
        expect(JSON.stringify((await loadResult(storage, id, "es-419", ENDED))?.content)).toBe(JSON.stringify(content));

        const single = await accept({ texts: TEXTS.slice(0, 1) });
        await finishLocale(storage, await claim(single), { result: resultWith(), succeeded: 1, failed: 0 }, ENDED);
        expect(await load(single)).toMatchObject({ status: "success", counts: { total: 1, completed: 1, succeeded: 1 } });
      },
      SLOW,
    );

    it("gives each job once, page by page, when many were made in the same millisecond", async () => {
      const made: { id: string; owner: string; cancelled: boolean }[] = [];
      for (let i = 0; i < 24; i++) {
        const owner = i % 3 === 0 ? "inger@example.com" : "service-account:ci";
        const id = await accept({ owner }, i < 20 ? NOW : NOW + 1);
        if (i % 4 === 0) await cancelJob(storage.db, id, NOW + 1);
        made.push({ id, owner, cancelled: i % 4 === 0 });
      }
      const filters: [Partial<Parameters<typeof listJobs>[1]>, (job: (typeof made)[number]) => boolean][] = [
        [{}, () => true],
        [{ owner: "inger@example.com" }, (job) => job.owner === "inger@example.com"],
        [{ status: "queued" }, (job) => !job.cancelled],
        [{ in: { project: "bookshop", source: "default" }, status: "cancelled" }, (job) => job.cancelled],
      ];
      for (const [filter, wanted] of filters) {
        for (const limit of [1, 5]) {
          const seen: string[] = [];
          let after: Parameters<typeof listJobs>[1]["after"];
          do {
            const page = await listJobs(storage.db, { ...filter, limit, after }, NOW + 2);
            expect(page.jobs.length).toBeLessThanOrEqual(limit);
            seen.push(...page.jobs.map((job) => job.id));
            after = page.next;
          } while (after && seen.length <= made.length);
          expect(seen.sort()).toEqual(
            made
              .filter(wanted)
              .map((job) => job.id)
              .sort(),
          );
        }
      }
    });

    it("refuses a truncated, missing or foreign file without touching the job", async () => {
      const id = await finished({ locales: ["fr-FR"] });
      const before = await load(id);
      const [row] = await storage.db.all("SELECT result FROM job_locales");
      for (const [path, read] of [
        [localePath(id, "fr-FR", String(row?.result)), () => loadResult(storage, id, "fr-FR", ENDED)],
        [inputPath(id), () => loadInput(storage.files, id)],
      ] as const) {
        const whole = (await storage.files.get(path)) as string;
        const bodies = [
          [whole.slice(0, whole.length / 2), "damaged"],
          ["", "damaged"],
          [JSON.stringify({ ...(JSON.parse(whole) as object), version: "1" }), "damaged"],
          [JSON.stringify({ version: 99, anything: true }), "version"],
        ] as const;
        for (const [body, reason] of bodies) {
          await storage.files.put(path, body);
          await expect(read()).rejects.toMatchObject({ name: "UnreadableJobFile", reason });
        }
      }
      await storage.files.deleteFolder(jobFolder(id));
      await expect(loadResult(storage, id, "fr-FR", ENDED)).rejects.toMatchObject({ reason: "missing" });
      await expect(loadInput(storage.files, id)).rejects.toMatchObject({ reason: "missing" });
      expect(await load(id)).toEqual(before);
    });

    it("keeps a job that nothing finished, however late the sweep, with its key", async () => {
      const given = await submission({ key: "order-1" });
      const { id } = await acceptJob(storage, given, NOW);
      await save(await claim(id), "a");
      const later = NOW + 400 * DAY;
      await sweepJobs(storage, { now: later, limit: 10 });
      expect(await deleteJobContent(storage, id, later)).toBe(false);
      expect(await stillThere()).toHaveLength(2);
      expect(await acceptJob(storage, given, later)).toEqual({ id, isNew: false });
    });

    it("keeps the key while the texts are kept, also with a shorter time for jobs", async () => {
      const given = await submission({ key: "order-1", limits: jobLimits({ metadataMs: HOUR }) });
      const { id } = await acceptJob(storage, given, NOW);
      await finishLocale(storage, await claim(id), SUCCESS, ENDED);
      expect(await acceptJob(storage, given, CONTENT_DUE - 1)).toEqual({ id, isNew: false });
      expect(await loadResult(storage, id, "fr-FR", CONTENT_DUE - 1)).toEqual(SUCCESS.result);
      expect(await loadResult(storage, id, "fr-FR", CONTENT_DUE)).toBeUndefined();
      expect(await acceptJob(storage, given, CONTENT_DUE)).toMatchObject({ isNew: true });
    });

    it("leaves no text behind when a worker that lost its claim writes after the texts were deleted", async () => {
      const id = await accept();
      const late = await claim(id, "fr-FR", NOW, NOW + 1);
      const mine = await claim(id, "fr-FR", NOW + 1);
      await finishLocale(storage, mine, SUCCESS, ENDED);
      await deleteJobContent(storage, id, ENDED);
      const progress = { outcomes: new Map([["a", done("SECRET progress")]]) };
      const times = { now: ENDED, until: ENDED + HOUR };
      await expect(saveProgress(storage, late, progress, times)).rejects.toThrow(ClaimLostError);
      const given = { result: resultWith({ content: "SECRET result" }), succeeded: 4, failed: 0 };
      await expect(finishLocale(storage, late, given, ENDED)).rejects.toThrow(ClaimLostError);
      await sweepJobs(storage, { now: CONTENT_DUE, limit: 10 });
      expect(await stillThere()).toEqual([]);
    });

    it("leaves no text behind when a finish is repeated after the texts were deleted", async () => {
      const id = await accept();
      const mine = await claim(id);
      await finishLocale(storage, mine, SUCCESS, ENDED);
      await deleteJobContent(storage, id, ENDED);
      // The first answer was lost, so the worker asks again.
      await finishLocale(storage, mine, SUCCESS, ENDED + 1).catch(() => {});
      await sweepJobs(storage, { now: CONTENT_DUE, limit: 10 });
      expect(await stillThere()).toEqual([]);
    });

    it("never hands progress of another split to a worker as fitting", async () => {
      const id = await accept();
      const mine = await claim(id);
      // An updated copy of the app splits the content into one text instead of four, before anything is saved.
      const updated = await fingerprintOf(id, [{ id: "a", text: "Text a. Text b. Text c. Text d." }]);
      expect(await readProgress(storage.files, mine, updated)).toMatchObject({ outcomes: new Map(), unreadable: { reason: "segments" } });
      const kept = await save(mine, "a");
      expect(await readProgress(storage.files, kept, updated)).toMatchObject({ outcomes: new Map(), unreadable: { reason: "segments" } });
    });
  });
}
