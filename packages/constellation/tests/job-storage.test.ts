import { linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, expect, it } from "vitest";

import { fileSnapshots, sqlite } from "../src/node/index.js";
import { defineJobStorageScenario } from "./scenarios/job-storage.js";

const directory = mkdtempSync(join(tmpdir(), "constellation-jobs-"));
afterAll(() => rmSync(directory, { recursive: true, force: true }));

// tests/workerd/job-storage.test.ts runs the same scenario with D1 and R2.
defineJobStorageScenario(
  () => ({ db: sqlite(join(directory, "constellation.db")), files: fileSnapshots(join(directory, "files")) }),
  "on Node",
);

it("replaces a file as a whole, so a crash while writing it again leaves the one that was there", async () => {
  const files = fileSnapshots(directory);
  await files.put("again/a.json", "first");
  // A second name for what is stored now. Writing into that file, instead of replacing it, would show here.
  linkSync(join(directory, "again/a.json"), join(directory, "again/before"));
  await files.put("again/a.json", "second");
  expect(await files.get("again/a.json")).toBe("second");
  expect(readFileSync(join(directory, "again/before"), "utf8")).toBe("first");
  expect(readdirSync(join(directory, "again")).sort()).toEqual(["a.json", "before"]);
});

it("leaves nothing behind when it can't replace a file", async () => {
  const folder = join(directory, "blocked");
  mkdirSync(join(folder, "a.json"), { recursive: true });
  await expect(fileSnapshots(directory).put("blocked/a.json", "x")).rejects.toThrow();
  expect(readdirSync(folder)).toEqual(["a.json"]);
});

it.each(["", "..", "jobs/", "jobs/../bundles"])("deletes nothing for the folder %j", async (folder) => {
  const files = fileSnapshots(join(directory, "guarded"));
  await files.put("bundles/a.json", "a release");
  await expect(files.deleteFolder(folder)).rejects.toThrow("isn't a folder");
  expect(await files.get("bundles/a.json")).toBe("a release");
});
