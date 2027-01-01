import { d1, r2 } from "@cloudflare/polystella-constellation/cloudflare";
import { createConstellation, passkeys } from "@cloudflare/polystella-constellation/server";
import { env } from "cloudflare:test";

import { defineSavesScenario } from "../../packages/constellation/tests/scenarios/saves.js";

let rowsRead = 0;
type Database = Parameters<typeof d1>[0];
type Statement = ReturnType<Database["prepare"]>;
/** `env.DB`, adding up the rows every query reads, which only D1 tells. */
const metered = {
  prepare(sql: string) {
    const counted = (statement: Statement): Statement =>
      new Proxy(statement, {
        get(target, name) {
          if (name === "bind") return (...params: never[]) => counted(target.bind(...params));
          if (name !== "all") return Reflect.get(target, name) as unknown;
          return async () => {
            const answer = await target.all();
            rowsRead += (answer.meta as { rows_read?: number } | undefined)?.rows_read ?? 0;
            return answer;
          };
        },
      });
    return counted(env.DB.prepare(sql) as unknown as Statement);
  },
  batch: (statements: Statement[]) => env.DB.batch(statements as never) as never,
} as unknown as Database;

// The built package without nodejs_compat, on D1 and R2: the same scenario as packages/constellation/tests/saves.test.ts.
defineSavesScenario(
  {
    createConstellation,
    passkeys,
    storage: () => ({ db: d1(metered), snapshots: r2(env.SNAPSHOTS) }),
    rowsRead: () => rowsRead,
  },
  "in workerd",
);
