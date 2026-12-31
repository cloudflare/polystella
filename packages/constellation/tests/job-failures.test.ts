import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import { afterAll, describe, expect, it } from "vitest";

import type { Job, JobResult } from "../src/jobs/contract.js";
import { JOB_EXAMPLES, JOB_RESULT_EXAMPLES } from "../src/jobs/examples.js";
import { jobLimits } from "../src/jobs/limits.js";
import { type LocaleClaim, acceptJob, claimLocale, loadJob } from "../src/jobs/store.js";
import { fileSnapshots, sqlite } from "../src/node/index.js";
import { migrate } from "../src/server/sql.js";
import { defineJobFailureScenario } from "./scenarios/job-failures.js";

const directory = mkdtempSync(join(tmpdir(), "constellation-job-failures-"));
afterAll(() => rmSync(directory, { recursive: true, force: true }));

// Each call opens its own connection to the one database file. tests/workerd/job-failures.test.ts runs the same with D1 and R2.
defineJobFailureScenario(
  () => ({ db: sqlite(join(directory, "constellation.db")), files: fileSnapshots(join(directory, "files")) }),
  "on Node",
  { runs: 10 },
);

const WORKERS = 4;
const ROUNDS = 15;

// Runs in each thread, on the built package as a second process of the app would.
const RACER = `
const { workerData: { dist, directory, me, gate, claims }, parentPort } = require("node:worker_threads");
(async () => {
  const { sqlite, fileSnapshots } = await import(dist + "node/index.js");
  const jobs = await import(dist + "jobs/store.js");
  const { jobLimits } = await import(dist + "jobs/limits.js");
  const { hashKey } = await import(dist + "translation/replay.js");
  const storage = { db: sqlite(directory + "/race.db"), files: fileSnapshots(directory + "/race-files") };
  const arrived = new Int32Array(gate);
  let meetings = 0;
  const together = () => {
    const all = ++meetings * ${WORKERS};
    Atomics.add(arrived, 0, 1);
    Atomics.notify(arrived, 0);
    for (let now; (now = Atomics.load(arrived, 0)) < all; ) if (Atomics.wait(arrived, 0, now, 5000) === "timed-out") throw new Error("alone");
  };
  const now = Date.parse("2027-01-31T09:30:00.000Z");
  const answers = [];
  for (let round = 0; round < ${ROUNDS}; round++) {
    const request = { content: "Hello " + (me === 0 ? "changed" : ""), targetLocales: ["fr-FR"], cache: "default" };
    const settings = { project: "p", source: "default", sourceLocale: "en-US", format: "text", fields: [], messageSyntax: "polystella", release: null, models: {} };
    const given = { owner: "ci", credential: null, key: await hashKey("ci", "jobs", "k" + round, request), input: { request, settings }, texts: [{ id: "a", text: "Hello" }], limits: jobLimits() };
    together();
    const accepted = await jobs.acceptJob(storage, given, now).catch((error) => ({ error: error.code ?? error.message }));
    together();
    const claimed = await jobs.claimLocale(storage.db, { jobId: claims[round][0].jobId, locale: "nl-NL" }, { now, until: now + 1000 });
    const result = { status: "success", content: "x", modelsUsed: [], warnings: [], errors: [], usage: { calls: 0, inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, reasoningTokens: 0, complete: true }, cache: { hits: 0, misses: 1, bypassed: 0 } };
    together();
    const { jobEnded } = await jobs.finishLocale(storage, claims[round][me], { result, succeeded: 1, failed: 0 }, now);
    answers.push({ accepted, claimed: claimed !== undefined, jobEnded });
  }
  parentPort.postMessage(answers);
})().catch((error) => { throw error; });
`;

interface Answer {
  accepted: { id?: string; isNew?: boolean; error?: string };
  claimed: boolean;
  jobEnded: boolean;
}

describe("several threads with their own connections to one database", () => {
  it("make one job for one key, give a locale to one, and close a job once", async () => {
    const storage = { db: sqlite(join(directory, "race.db")), files: fileSnapshots(join(directory, "race-files")) };
    await migrate(storage.db);
    const now = Date.parse("2027-01-31T09:30:00.000Z");
    const locales = ["de-DE", "fr-FR", "pt-PT", "sv-SE", "nl-NL"];
    const settings = { project: "p", source: "default", sourceLocale: "en-US", format: "text" as const, fields: [], release: null };
    const claims: (LocaleClaim | undefined)[][] = [];
    for (let round = 0; round < ROUNDS; round++) {
      const { id } = await acceptJob(
        storage,
        {
          owner: "ci",
          credential: null,
          input: {
            request: { content: "x", targetLocales: locales, cache: "default" },
            settings: { ...settings, messageSyntax: "polystella", models: {} },
          },
          texts: [{ id: "a", text: "x" }],
          limits: jobLimits(),
        },
        now,
      );
      const mine = [];
      for (const locale of locales.slice(0, WORKERS))
        mine.push(await claimLocale(storage.db, { jobId: id, locale }, { now, until: now + 60_000 }));
      claims.push(mine);
    }

    const gate = new SharedArrayBuffer(4);
    const dist = new URL("../dist/", import.meta.url).href;
    const answers = await Promise.all(
      Array.from(
        { length: WORKERS },
        (_, me) =>
          new Promise<Answer[]>((resolve, reject) => {
            const worker = new Worker(RACER, { eval: true, workerData: { dist, directory, me, gate, claims } });
            worker.once("message", resolve).once("error", reject);
          }),
      ),
    );

    for (let round = 0; round < ROUNDS; round++) {
      const mine = answers.map((of) => of[round] as Answer);
      // The first thread sends another request with the same key than the other three.
      const made = mine.filter(({ accepted }) => accepted.isNew);
      expect(made).toHaveLength(1);
      const losers = mine.filter(({ accepted }) => accepted.error !== undefined);
      expect(losers.every(({ accepted }) => accepted.error === "IDEMPOTENCY_KEY_REUSED")).toBe(true);
      expect([1, WORKERS - 1]).toContain(losers.length);
      expect(new Set(mine.flatMap(({ accepted }) => accepted.id ?? [])).size).toBe(1);
      expect(mine.filter(({ claimed }) => claimed)).toHaveLength(1);
      expect(mine.filter(({ jobEnded }) => jobEnded)).toHaveLength(0);
      const job = await loadJob(storage.db, claims[round]?.[0]?.jobId ?? "", now);
      expect(job).toMatchObject({ status: "running", counts: { total: 5, completed: 4, succeeded: 4 } });
    }
  }, 30_000);
});

describe("the example answers agree with themselves", () => {
  const results: Record<string, Record<string, JobResult>> = JOB_RESULT_EXAMPLES;

  it.each(Object.entries(results))("their results say what the job says: %s", (name, ofLocale) => {
    const job: Job = JOB_EXAMPLES[name as keyof typeof JOB_EXAMPLES];
    for (const [locale, result] of Object.entries(ofLocale)) {
      const said = job.locales[locale];
      if (!said) throw new Error(`${locale} is not in the job`);
      expect(Object.keys((result.content ?? {}) as object)).toHaveLength(said.counts.succeeded);
      const errors = new Map<string, number>();
      for (const { code } of result.errors) errors.set(code, (errors.get(code) ?? 0) + 1);
      expect(Object.fromEntries(errors)).toEqual(Object.fromEntries(said.errors.map(({ code, count }) => [code, count])));
      expect(said.counts.failed + (errors.get("CANCELLED") ?? 0) + said.counts.succeeded).toBe(said.counts.total);
    }
    // Every locale that did some work has a result.
    const worked = Object.entries(job.locales).filter(([, l]) => l.status !== "cancelled" || l.counts.completed > 0);
    expect(Object.keys(ofLocale).sort()).toEqual(worked.map(([locale]) => locale).sort());
  });
});
