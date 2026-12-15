import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { runCheckUi } from "../../src/cli/check-ui.js";
import { runSyncUi } from "../../src/cli/sync-ui.js";

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function project(files: Record<string, string>, astroConfig?: string) {
  const root = await mkdtemp(path.join(tmpdir(), "polystella-diagnostics-"));
  roots.push(root);
  await writeFile(
    path.join(root, "astro.config.mjs"),
    astroConfig ?? 'export default { i18n: { defaultLocale: "en", locales: ["en", "fr"] } };',
  );
  const dir = path.join(root, "src/content/i18n");
  await mkdir(dir, { recursive: true });
  for (const [name, text] of Object.entries(files)) await writeFile(path.join(dir, name), text);
  const out: string[] = [];
  const deps = { cwd: root, log: () => undefined, err: (message: string) => out.push(message) };
  return { root, out, deps };
}

describe("sync-ui diagnostics", () => {
  it("apply: reports a missing default-locale file", async () => {
    const { root, out, deps } = await project({});
    expect(await runSyncUi({ check: false, help: false }, deps)).toBe(1);
    expect(out).toHaveLength(1);
    expect(out[0]?.startsWith("[polystella] ")).toBe(true);
    expect(out[0]).toContain(`default-locale UI-strings file not found at ${path.join(root, "src/content/i18n/en.json")}.`);
    expect(out[0]).toContain("Create it (even as `{}`) before running sync-ui.");
  });

  it("--check: reports a missing default-locale file", async () => {
    const { root, out, deps } = await project({});
    expect(await runSyncUi({ check: true, help: false }, deps)).toBe(1);
    expect(out).toEqual([`[polystella] default-locale UI-strings file not found at ${path.join(root, "src/content/i18n/en.json")}.`]);
  });

  it("apply: reports a malformed target locale file", async () => {
    const { root, out, deps } = await project({ "en.json": '{"a":"A"}', "fr.json": "{nope" });
    expect(await runSyncUi({ check: false, help: false }, deps)).toBe(1);
    expect(out).toHaveLength(1);
    expect(out[0]?.startsWith("[polystella] ")).toBe(true);
    expect(out[0]).toContain(`failed to parse ${path.join(root, "src/content/i18n/fr.json")}: `);
  });

  it("reports a thrown non-Error value from astro.config.mjs", async () => {
    const { out, deps } = await project({}, 'throw "boom";');
    expect(await runSyncUi({ check: false, help: false }, deps)).toBe(1);
    expect(out).toHaveLength(1);
    expect(out[0]?.startsWith("[polystella] failed to load ")).toBe(true);
    expect(out[0]).toContain("astro.config.mjs");
    expect(out[0]).toContain("boom");
  });
});

describe("check-ui diagnostics", () => {
  it("reports a missing default-locale file", async () => {
    const { root, out, deps } = await project({});
    expect(await runCheckUi({ help: false }, deps)).toBe(1);
    expect(out).toEqual([`[polystella] default-locale UI-strings file not found at ${path.join(root, "src/content/i18n/en.json")}.`]);
  });

  it("rejects with the file path when a locale file is malformed JSON", async () => {
    const { root, deps } = await project({ "en.json": '{"a":"A"}', "fr.json": "{nope" });
    await expect(runCheckUi({ help: false }, deps)).rejects.toThrow(
      `[polystella] failed to parse UI-strings JSON at ${path.join(root, "src/content/i18n/fr.json")}: `,
    );
  });
});
