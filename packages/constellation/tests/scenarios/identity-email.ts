// Which emails from the deployment's `identity` count as signed in, on Node and on workerd.
import { beforeAll, beforeEach, describe, expect, it } from "vitest";

import type { Constellation, ConstellationOptions, MachineIdentity, SignedInUser, SqlDatabase } from "../../src/server/index.js";

export interface IdentityEmailHost {
  createConstellation(options: ConstellationOptions): Constellation;
  storage(): Pick<ConstellationOptions, "db" | "snapshots">;
}

const ORIGIN = "https://glossary.test";
const ADMIN = "inger@example.com";
const BLANKS = [
  ["empty", ""],
  ["a space", " "],
  ["a tab", "\t"],
  ["a line break", "\n"],
] as const;
const BLANK_ENTRIES = BLANKS.map(([, email]) => email);

export function defineIdentityEmailScenario(host: IdentityEmailHost, where: string): void {
  describe(`the signed-in email ${where}`, () => {
    let storage: ReturnType<IdentityEmailHost["storage"]>;
    let db: SqlDatabase;
    let app: Constellation;
    let user: SignedInUser | MachineIdentity | null;
    let queries: string[] = [];

    const build = (admins: string[]): void => {
      const recording: SqlDatabase = {
        all: (sql, params) => {
          queries.push(sql);
          return db.all(sql, params);
        },
        batch: (statements) => {
          queries.push(...statements.map((statement) => statement.sql));
          return db.batch(statements);
        },
      };
      app = host.createConstellation({ ...storage, db: recording, identity: async () => user, admins });
    };

    const answerOf = async (path: string, body?: unknown) => {
      const init =
        body === undefined ? {} : { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) };
      const response = await app.fetch(new Request(`${ORIGIN}${path}`, init));
      const answer = (await response.json()) as { error?: string; me?: unknown; people?: unknown[] };
      return { status: response.status, error: answer.error, me: answer.me, people: answer.people };
    };
    const read = () => answerOf("/api/overview");
    const write = () => answerOf("/api/people?answer=overview", { email: "new@example.com", name: "New", grants: [] });
    const readAndWrite = async () => {
      const answers = [await read(), await write()];
      return answers.map(({ status, error }) => ({ status, error }));
    };
    const signInFirst = { status: 401, error: "Sign in to use Constellation" };
    const savedPeople = async () => (await db.all("SELECT email FROM people ORDER BY email")).map((row) => row.email);

    beforeAll(async () => {
      storage = host.storage();
      db = storage.db;
      build([ADMIN]);
      // The first request creates the tables.
      user = null;
      await read();
    });

    beforeEach(async () => {
      user = null;
      await db.batch([{ sql: "DELETE FROM people", params: [] }]);
    });

    describe.each([
      ["", [ADMIN]],
      [", also with blank entries in the admin list", [ADMIN, ...BLANK_ENTRIES]],
    ])("when blank%s", (_case, admins) => {
      it.each(BLANKS)("asks to sign in and saves nobody for %s", async (_label, email) => {
        build(admins);
        // The first request also creates the tables.
        await read();
        queries = [];
        user = { email };
        expect(await readAndWrite()).toEqual([signInFirst, signInFirst]);
        expect(queries.filter((sql) => /\bpeople\b/.test(sql))).toEqual([]);
        expect(await savedPeople()).toEqual([]);
      });
    });

    it("gives blank entries in the admin list no rights", async () => {
      build([ADMIN, ...BLANK_ENTRIES]);
      for (const email of BLANK_ENTRIES) {
        await db.batch([{ sql: "INSERT INTO people (email, name, grants) VALUES (?, 'Nobody', '[]')", params: [email] }]);
      }
      user = { email: ADMIN };
      expect((await read()).people).toEqual(
        expect.arrayContaining(BLANK_ENTRIES.map((email) => expect.objectContaining({ email, admin: false }))),
      );
    });

    it.each([ADMIN, "Inger@Example.COM"])("signs in %s as an admin", async (email) => {
      build(["INGER@example.com", ""]);
      user = { email };
      expect(await read()).toMatchObject({ status: 200, me: { email: ADMIN, admin: true } });
      expect((await write()).status).toBe(200);
      expect(await savedPeople()).toEqual([ADMIN, "new@example.com"]);
    });

    it("signs in someone who is not an admin", async () => {
      build([ADMIN, ""]);
      user = { email: "Roberta@example.com" };
      expect(await read()).toMatchObject({ status: 200, me: { email: "roberta@example.com", admin: false } });
      expect((await write()).status).toBe(403);
      expect(await savedPeople()).toEqual(["roberta@example.com"]);
    });

    it("keeps the spaces around an email that isn't blank", async () => {
      build([ADMIN]);
      user = { email: ` ${ADMIN} ` };
      expect(await read()).toMatchObject({ status: 200, me: { email: ` ${ADMIN} `, admin: false } });
      build([` ${ADMIN} `]);
      expect(await read()).toMatchObject({ status: 200, me: { email: ` ${ADMIN} `, admin: true } });
      expect(await savedPeople()).toEqual([` ${ADMIN} `]);
    });

    it.each([
      ["no identity", null],
      ["a machine identity", { machine: "made-up.access" }],
    ])("asks %s to sign in on the workspace", async (_case, identity) => {
      build([ADMIN, ""]);
      user = identity;
      expect(await readAndWrite()).toEqual([signInFirst, signInFirst]);
      expect(await savedPeople()).toEqual([]);
    });
  });
}
