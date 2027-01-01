import type { TranslationOutcome } from "@cloudflare/polystella-core";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import * as z from "zod";

import { type AccountGrant, PERMISSIONS, type ServiceAccount, accountCan } from "../src/index.js";
import { JOB_STATUSES, type Job, type JobResult, jobResultSchema, jobSchema } from "../src/jobs/contract.js";
import { JOB_EXAMPLES, JOB_RESULT_EXAMPLES } from "../src/jobs/examples.js";
import { DEFAULT_JOB_LIMITS, type JobLimits, jobLimits } from "../src/jobs/limits.js";
import { acceptJob, cancelJob, claimLocale, finishLocale, loadJob, loadResult, saveProgress } from "../src/jobs/store.js";
import { fileSnapshots, sqlite } from "../src/node/index.js";
import { HttpError, accountGrant } from "../src/server/parse.js";
import { migrate } from "../src/server/sql.js";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

describe("the example answers", () => {
  const directory = mkdtempSync(join(tmpdir(), "constellation-job-examples-"));
  afterAll(() => rmSync(directory, { recursive: true, force: true }));

  const jobs = Object.entries(JOB_EXAMPLES) as [keyof typeof JOB_EXAMPLES, Job][];
  const results: Record<string, Record<string, JobResult>> = JOB_RESULT_EXAMPLES;

  it("has every state, and one job whose texts expired", () => {
    expect(Object.keys(JOB_EXAMPLES).sort()).toEqual([...JOB_STATUSES, "expired"].sort());
    for (const status of JOB_STATUSES) expect(JOB_EXAMPLES[status].status).toBe(status);
  });

  it.each(jobs)("fits the schemas and has no other fields: %s", (name, job) => {
    expect(jobSchema.parse(job)).toEqual(job);
    for (const result of Object.values(results[name] ?? {})) expect(jobResultSchema.parse(result)).toEqual(result);
  });

  // So an example can't say something that a real job never does.
  it.each(jobs)("is what the storage answers: %s", async (name, example) => {
    const storage = { db: sqlite(), files: fileSnapshots(join(directory, name)) };
    await migrate(storage.db);
    const { targetLocales, project, source, owner } = example;
    const created = Date.parse(example.createdAt);
    const ended = Date.parse(example.endedAt ?? "2027-01-31T09:31:00.000Z");
    const ofJob = results[name === "expired" ? "success" : name] ?? { "fr-FR": JOB_RESULT_EXAMPLES.success["fr-FR"] };
    const texts = ["cart.title", "cart.empty", "checkout.pay", "checkout.total"].map((id) => ({ id, text: id }));
    const settings = { project, source, sourceLocale: "en-US", format: "catalog" as const, fields: [], release: null, models: {} };
    const { id } = await acceptJob(
      storage,
      {
        owner,
        credential: null,
        input: { request: { content: {}, targetLocales, cache: "default" }, settings: { ...settings, messageSyntax: "polystella" } },
        texts,
        limits: jobLimits(),
      },
      created,
    );
    const finishing: (() => Promise<unknown>)[] = [];
    for (const [locale, { status, counts }] of Object.entries(example.locales)) {
      const result = example.status === "queued" ? undefined : ofJob[locale];
      if (status !== "running" && !result) continue;
      const now = Date.parse(example.startedAt ?? "");
      const until = now + HOUR;
      const claim = await claimLocale(storage.db, { jobId: id, locale }, { now, until });
      if (!claim) throw new Error("The locale isn't free");
      const outcomes = new Map(
        texts
          .slice(0, counts.completed)
          .map((text, i): [string, TranslationOutcome] => [
            text.id,
            i < counts.succeeded
              ? { status: "translated", translation: "x", modelId: "alpha", attempts: 1 }
              : { status: "failed", codes: ["PROVIDER_ERROR"], reasons: [], attempts: 1 },
          ]),
      );
      const saved = await saveProgress(storage, claim, { outcomes }, { now, until });
      if (result) finishing.push(() => finishLocale(storage, saved, { result, ...counts }, ended));
    }
    if (example.status.startsWith("cancel")) await cancelJob(storage.db, id, ended);
    for (const finish of finishing) await finish();
    const seenAt = example.contentExpired ? ended + 7 * DAY : ended;
    expect(await loadJob(storage.db, id, seenAt)).toEqual({ ...example, id });
    if (example.contentExpired || !results[name]) return;
    for (const locale of targetLocales) expect(await loadResult(storage, id, locale, seenAt)).toEqual(ofJob[locale]);
  });

  it("gives dates as plain text, because generated clients turn date-time into something else", () => {
    expect(JSON.stringify(z.toJSONSchema(jobSchema, { io: "input" }))).not.toContain('"format"');
  });
});

describe("limits of background jobs", () => {
  it("keeps texts for 7 days, at most 30, jobs for 30 days, and lets a job take a day", () => {
    expect(jobLimits()).toEqual({ lifetimeMs: DAY, contentMs: 7 * DAY, maxContentMs: 30 * DAY, metadataMs: 30 * DAY });
    expect(jobLimits({ maxContentMs: 90 * DAY, contentMs: 60 * DAY })).toMatchObject({ maxContentMs: 90 * DAY, contentMs: 60 * DAY });
    expect(jobLimits({ lifetimeMs: undefined } as never)).toEqual(DEFAULT_JOB_LIMITS);
  });

  it.each([
    [{ metadataMs: HOUR - 1 }, /metadataMs must be a whole number from 3600000 to/],
    [{ lifetimeMs: 0 }, /lifetimeMs/],
    [{ contentMs: 1.5 }, /contentMs/],
    // Past the last date the database can write, a job would never expire.
    [{ metadataMs: Number.MAX_SAFE_INTEGER }, /metadataMs/],
    [{ contentMs: 31 * DAY }, /contentMs can't be more than maxContentMs/],
    [{ contentDays: 7 }, /contentDays is not a limit/],
  ])("refuses %j", (own, message) => {
    expect(() => jobLimits(own as Partial<JobLimits>)).toThrow(message);
  });
});

describe("the permissions for other callers' jobs", () => {
  it("count per project, source and locale, and only for the one that is granted", () => {
    const grant = { project: "bookshop", source: "default", locale: "fr-FR", permissions: ["jobs:read"] } as unknown as AccountGrant;
    const account: ServiceAccount = { id: "ci", name: "CI", grants: [grant], disabled: false };
    const scope = { project: "bookshop", source: "default", locale: "fr-FR" };
    expect(accountCan(account, "jobs:read", scope, [])).toBe(true);
    expect(accountCan(account, "jobs:manage", scope, [])).toBe(false);
    expect(accountCan(account, "translate", scope, [])).toBe(false);
    for (const other of [{ project: "library" }, { source: "blog" }, { locale: "pt-PT" }])
      expect(accountCan(account, "jobs:read", { ...scope, ...other }, [])).toBe(false);
    expect(accountCan({ ...account, disabled: true }, "jobs:read", scope, [])).toBe(false);
  });

  it("can't be granted yet, and the app doesn't offer them", () => {
    expect(PERMISSIONS.filter((permission) => permission.startsWith("jobs:"))).toEqual([]);
    for (const permission of ["jobs:read", "jobs:manage"]) {
      const grant = { project: "bookshop", source: "*", locale: "*", permissions: ["translate"] };
      expect(accountGrant(grant, "grants[0]")).toEqual(grant);
      expect(() => accountGrant({ ...grant, permissions: [permission] }, "grants[0]")).toThrow(HttpError);
    }
  });
});
