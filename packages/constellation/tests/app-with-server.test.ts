import { expect, it } from "vitest";

import type { Entity } from "../src/index.js";
import { sqlite } from "../src/node/index.js";
import { type ConstellationState, createConstellation, memorySnapshots } from "../src/server/index.js";
import { createSync } from "../ui/src/sync.js";
import { GLOBAL, previewing, rule } from "./fixtures.js";

const tone = (instruction: string, id = "tone"): Entity => ({ kind: "rule", value: rule(id, id, GLOBAL, instruction) });

it("keeps the app's own data equal to the server's through saves, a conflict, an import, a publish and a discard", async () => {
  let email = "inger@example.com";
  const server = previewing(createConstellation)({
    db: sqlite(),
    snapshots: memorySnapshots(),
    admins: ["inger@example.com", "roberta@example.com"],
    identity: async () => ({ email }),
    formats: [{ id: "entities", label: "Entities", import: ({ content }: { content: string }) => JSON.parse(content) as Entity[] }],
    log: () => {},
  });
  const open = async (who: string) => {
    const errors: string[] = [];
    const conflicts: Entity[] = [];
    let shown: ConstellationState | undefined;
    const fetch = (path: string, init?: RequestInit) => {
      email = who;
      return server.fetch(new Request(`https://constellation.test${path}`, init));
    };
    const sync = createSync({
      fetch,
      show: (s) => (shown = s),
      fail: (m) => errors.push(m),
      decide: async (_, now) => {
        conflicts.push(...now.drafts.flatMap((d) => d.after ?? []));
        return true;
      },
    });
    await sync.load();
    const sameAsServer = async () => {
      const now = (await (await fetch("/api/state")).json()) as ConstellationState;
      expect(errors).toEqual([]);
      expect(shown?.workspace).toEqual(now.workspace);
      // A saved draft also has its place, `stored`, which the state leaves out.
      expect(shown?.drafts).toHaveLength(now.drafts.length);
      expect(shown?.drafts).toMatchObject(now.drafts);
      return now.drafts;
    };
    return { sync, conflicts, sameAsServer };
  };

  const inger = await open("inger@example.com");
  const roberta = await open("roberta@example.com");
  expect(await inger.sync.save([{ after: tone("Be warm.") }])).toBe(true);
  await inger.sameAsServer();
  expect(await inger.sync.save([{ after: tone("Be kind.") }])).toBe(true);
  await inger.sameAsServer();

  // Roberta's page is from before both, so she sees Inger's text and saves over it.
  expect(await roberta.sync.save([{ after: tone("Be brief.") }])).toBe(true);
  expect(roberta.conflicts).toEqual([tone("Be kind.")]);
  await roberta.sameAsServer();

  await inger.sync.load();
  const content = JSON.stringify([tone("Be clear."), tone("Be short.", "length")]);
  const imported = await inger.sync.send<{ imported: number; conflicts: Entity[] }>("/api/import", {
    format: "entities",
    scope: GLOBAL,
    content,
  });
  expect(imported).toMatchObject({ imported: 1, conflicts: [tone("Be clear.")] });
  await inger.sync.load();
  const drafts = await inger.sameAsServer();
  expect(drafts).toHaveLength(2);

  expect(await inger.sync.write("/api/publish", { drafts: drafts.slice(0, 1), note: "" })).not.toBeNull();
  expect(await inger.sameAsServer()).toHaveLength(1);
  expect(await inger.sync.write("/api/drafts/discard", { drafts: drafts.slice(1) })).not.toBeNull();
  expect(await inger.sameAsServer()).toEqual([]);
});
