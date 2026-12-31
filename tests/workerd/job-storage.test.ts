import { d1, r2 } from "@cloudflare/polystella-constellation/cloudflare";
import { env } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";

import { type JobFilter, findFreeLocales, listJobs } from "../../packages/constellation/src/jobs/store.js";
import { migrate } from "../../packages/constellation/src/server/sql.js";
import { defineJobStorageScenario } from "../../packages/constellation/tests/scenarios/job-storage.js";

// D1 and R2 without nodejs_compat: the same scenario as packages/constellation/tests/job-storage.test.ts.
defineJobStorageScenario(() => ({ db: d1(env.DB), files: r2(env.SNAPSHOTS) }), "in workerd");

// Only D1 reports the rows a query reads.
describe("the rows a list of jobs reads", () => {
  const JOBS = 3000;
  const LIMIT = 10;
  const START = Date.parse("2027-01-01T00:00:00.000Z");
  const time = (n: number): string => new Date(START + n * 60_000).toISOString();
  let rowsRead = 0;
  const metered: ReturnType<typeof d1> = {
    ...d1(env.DB),
    async all(sql, params = []) {
      const { results, meta } = await env.DB.prepare(sql)
        .bind(...params)
        .all();
      rowsRead += meta.rows_read;
      return results as Awaited<ReturnType<typeof metered.all>>;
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
  it.each(filters)("is one for each job it gives and one for its index entry: %j", async (filter) => {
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

  it("doesn't grow with the jobs that are over when work is looked for", async () => {
    rowsRead = 0;
    expect(await findFreeLocales(metered, { since: START + JOBS * 60_000, limit: LIMIT })).toHaveLength(LIMIT);
    expect(rowsRead).toBeLessThanOrEqual(2 * LIMIT + 2);
  });
});
