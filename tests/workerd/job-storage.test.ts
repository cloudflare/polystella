import { d1, r2 } from "@cloudflare/polystella-constellation/cloudflare";
import { env } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";

import { type JobFilter, findFreeLocales, listJobs, sweepJobs } from "../../packages/constellation/src/jobs/store.js";
import { type SqlRow, migrate } from "../../packages/constellation/src/server/sql.js";
import { defineJobStorageScenario } from "../../packages/constellation/tests/scenarios/job-storage.js";

// D1 and R2 without nodejs_compat: the same scenario as packages/constellation/tests/job-storage.test.ts.
defineJobStorageScenario(() => ({ db: d1(env.DB), files: r2(env.SNAPSHOTS) }), "in workerd");

// Only D1 reports the rows a query reads.
describe("the rows read for jobs", () => {
  const JOBS = 3000;
  const LIMIT = 10;
  const START = Date.parse("2027-01-01T00:00:00.000Z");
  const time = (n: number): string => new Date(START + n * 60_000).toISOString();
  let rowsRead = 0;
  const batchReads: number[] = [];
  const metered: ReturnType<typeof d1> = {
    ...d1(env.DB),
    async all(sql, params = []) {
      const { results, meta } = await env.DB.prepare(sql)
        .bind(...params)
        .all();
      rowsRead += meta.rows_read;
      return results as Awaited<ReturnType<typeof metered.all>>;
    },
    async batch(statements) {
      const rows: SqlRow[][] = [];
      let reads = 0;
      for (const { results, meta } of await env.DB.batch(statements.map(({ sql, params = [] }) => env.DB.prepare(sql).bind(...params)))) {
        rows.push(results as SqlRow[]);
        reads += meta.rows_read;
      }
      batchReads.push(reads);
      return rows;
    },
  };

  beforeAll(async () => {
    await migrate(metered);
    await env.DB.prepare("DELETE FROM jobs").run();
    // The jobs that a filter looks for are the oldest, behind all the others.
    const rare = (n: string): string => `${n} < 20`;
    await env.DB.prepare(
      `WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < ?1)
       INSERT INTO jobs (id, owner, project, source, target_locales, status, segments, fingerprint, created_at, deadline_at, content_ms, metadata_ms)
       SELECT 'job-' || i, iif(${rare("i")}, 'rare', 'often'), iif(${rare("i")}, 'rare', 'often'), iif(${rare("i")}, 'rare', 'often'),
         '["fr-FR"]', iif(${rare("i")}, 'failed', 'success'), 1, 'f', strftime('%Y-%m-%dT%H:%M:%fZ', ?2, i || ' minutes'), '', 1, 1 FROM n`,
    )
      .bind(JOBS - 1, time(0))
      .run();
    await env.DB.prepare(
      `INSERT INTO job_locales (job_id, locale, status, held_until, ended_at)
       SELECT id, 'fr-FR', status, created_at, iif(status = 'failed', NULL, created_at) FROM jobs`,
    ).run();
  });

  const places: JobFilter["in"][] = [undefined, { project: "rare" }, { project: "rare", source: "rare" }];
  const filters = places.flatMap((place) =>
    [undefined, "rare"].flatMap((owner) => [undefined, "failed" as const].map((status) => ({ in: place, owner, status }))),
  );
  it.each(filters)("are one for each job of a list and one for its index entry: %j", async (filter) => {
    for (const page of [
      {},
      { createdAfter: START + 60_000 },
      { after: { id: "job-15", createdAt: time(15) }, createdAfter: START + 60_000 },
    ]) {
      rowsRead = 0;
      expect((await listJobs(metered, { ...filter, ...page, limit: LIMIT }, START)).jobs).toHaveLength(LIMIT);
      expect(rowsRead).toBeLessThanOrEqual(2 * LIMIT + 2);
    }
  });

  it("don't grow with the jobs that are over when work is looked for", async () => {
    rowsRead = 0;
    expect(await findFreeLocales(metered, { since: START + JOBS * 60_000, limit: LIMIT })).toHaveLength(LIMIT);
    expect(rowsRead).toBeLessThanOrEqual(2 * LIMIT + 2);
  });

  it("don't grow with the jobs that a sweep has to leave for the next one", async () => {
    // As after a long stop: the time of every job is over, and no texts are deleted yet.
    const over = time(0);
    await env.DB.prepare("UPDATE jobs SET ended_at = ?1, content_expires_at = ?1, metadata_expires_at = ?1").bind(over).run();
    for (let sweep = 0; sweep < 2; sweep++) {
      batchReads.length = 0;
      await sweepJobs({ db: metered, files: r2(env.SNAPSHOTS) }, { now: START, limit: LIMIT });
      // The first one looks for what is due.
      expect(batchReads[0]).toBeLessThanOrEqual(2 * 2 * LIMIT + 3);
      expect(batchReads.length).toBeGreaterThan(LIMIT);
    }
  });
});
