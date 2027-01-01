// How a passkey sign-in reads its session cookie, on Node and on workerd.
import { beforeAll, describe, expect, it } from "vitest";

import type { Constellation, ConstellationOptions, SqlDatabase, passkeys } from "../../src/server/index.js";
import { sha256 } from "../../src/sha256.js";

export interface SessionCookieHost {
  createConstellation(options: ConstellationOptions): Constellation;
  passkeys: typeof passkeys;
  storage(): Pick<ConstellationOptions, "db" | "snapshots">;
  /** Space characters other than space and tab, each written as this host puts it in a header it received. */
  otherSpaces: [label: string, text: string][];
}

const ADMIN = "inger@example.com";
const TOKEN = "made-up-session";

export function defineSessionCookieScenario(host: SessionCookieHost, where: string): void {
  describe.each([
    ["https://glossary.test", "__Host-constellation-session"],
    ["http://localhost:8787", "constellation-session"],
  ])(`the session cookie of %s ${where}`, (origin, name) => {
    let app: Constellation;
    let db: SqlDatabase;
    const cookie = `${name}=${TOKEN}`;

    const statusOf = async (header?: string): Promise<number> =>
      (await app.fetch(new Request(`${origin}/api/overview`, header === undefined ? {} : { headers: { cookie: header } }))).status;

    beforeAll(async () => {
      const storage = host.storage();
      db = storage.db;
      app = host.createConstellation({ ...storage, identity: host.passkeys({ origin }), admins: [ADMIN] });
      // The first request creates the tables.
      await app.fetch(new Request(`${origin}/api/auth/status`));
      await db.batch([
        {
          sql: "INSERT OR REPLACE INTO sessions (hash, email, expires_at) VALUES (?, ?, ?)",
          params: [await sha256(TOKEN), ADMIN, "2999-01-01T00:00:00.000Z"],
        },
      ]);
    });

    it.each([
      ["alone", cookie],
      ["first", `${cookie}; theme=dark`],
      ["last", `theme=dark; ${cookie}`],
      ["between others", `theme=dark; ${cookie}; lang=en`],
      ["without a space after the semicolon", `theme=dark;${cookie}`],
      ["with spaces around it", `theme=dark;   ${cookie}   ; lang=en`],
      ["with tabs around it", `theme=dark;\t\t${cookie}\t\t; lang=en`],
      ["with spaces and tabs around it", `theme=dark; \t ${cookie} \t ; lang=en`],
      ["with a value that goes on after =", `${cookie}=more`],
      ["after an empty one of the same name", `${name}= \t; ${cookie}`],
    ])("is read %s", async (_case, header) => {
      expect(await statusOf(header)).toBe(200);
    });

    it.each([
      ["no cookie header", undefined],
      ["only other cookies", "theme=dark; lang=en"],
      ["an empty header", ""],
      ["an empty value", `${name}=`],
      ["the name alone", name],
    ])("is missing with %s", async (_case, header) => {
      expect(await statusOf(header)).toBe(401);
    });

    it.each(host.otherSpaces)("keeps %s as part of the name or value", async (_label, other) => {
      const headers = [`${other}${cookie}`, `theme=dark; ${other}${cookie}`, `${name}${other}=${TOKEN}`, `${cookie}${other}`];
      expect(await Promise.all(headers.map(statusOf))).toEqual([401, 401, 401, 401]);
    });
  });
}
