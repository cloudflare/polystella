import { d1, r2 } from "@cloudflare/polystella-constellation/cloudflare";
import { env } from "cloudflare:test";
import { expect, it } from "vitest";

import { defineJobFailureScenario } from "../../packages/constellation/tests/scenarios/job-failures.js";

// D1 and R2 without nodejs_compat: the same scenario as packages/constellation/tests/job-failures.test.ts.
defineJobFailureScenario(() => ({ db: d1(env.DB), files: r2(env.SNAPSHOTS) }), "in workerd", { runs: 3 });

// R2 lists and deletes at most 1,000 files at once.
it("deletes a folder of more files than R2 gives in one list, and nothing beside it", async () => {
  const files = r2(env.SNAPSHOTS);
  const outside = ["jobs/many-other/a.json", "jobs/many", "bundles/many/a.json"];
  for (const key of outside) await files.put(key, "kept");
  await Promise.all(Array.from({ length: 1005 }, (_, i) => files.put(`jobs/many/fr-FR/${i}.json`, "x")));
  await files.deleteFolder("jobs/many");
  expect((await env.SNAPSHOTS.list({ prefix: "jobs/many/" })).objects).toEqual([]);
  expect(await Promise.all(outside.map((key) => files.get(key)))).toEqual(["kept", "kept", "kept"]);
});
