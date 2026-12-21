import { describe, expect, it } from "vitest";

import { sqlite } from "../src/node/index.js";
import { migrate } from "../src/server/sql.js";

describe("migrate", () => {
  it("renames the site columns of a database made before projects, keeping its rows", async () => {
    const db = sqlite();
    await db.batch([
      { sql: "CREATE TABLE schema_version (version INTEGER NOT NULL)" },
      ...[1, 2, 3].map((version) => ({ sql: "INSERT INTO schema_version (version) VALUES (?)", params: [version] })),
      { sql: "CREATE TABLE releases (site TEXT NOT NULL, number INTEGER NOT NULL, PRIMARY KEY (site, number))" },
      { sql: "CREATE TABLE delivery (site TEXT PRIMARY KEY, pin INTEGER)" },
      { sql: "INSERT INTO releases (site, number) VALUES ('blog', 1)" },
      { sql: "INSERT INTO delivery (site, pin) VALUES ('blog', 1)" },
    ]);

    await migrate(db);

    expect(await db.all("SELECT project, number FROM releases")).toEqual([{ project: "blog", number: 1 }]);
    expect(await db.all("SELECT project, pin FROM delivery")).toEqual([{ project: "blog", pin: 1 }]);
  });
});
