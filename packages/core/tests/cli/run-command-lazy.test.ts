import { describe, expect, it, vi } from "vitest";

const loaded = vi.hoisted(() => ({ modules: [] as string[] }));

for (const handler of ["check-ui", "sync-ui", "translate-ui"]) {
  vi.doMock(`../../src/cli/${handler}.js`, async (importOriginal) => {
    loaded.modules.push(handler);
    return importOriginal();
  });
}

vi.doMock("s3mini", async (importOriginal) => {
  loaded.modules.push("s3mini");
  return importOriginal();
});

// One sequential scenario: the module cache and the load log are shared state.
describe("catalog command lazy loading", () => {
  it("loads only the requested handler when it runs, and offline handlers skip the remote glossary client", async () => {
    const { CATALOG_CLI_USAGE, isCatalogCommand, runCatalogCommand } = await import("../../src/cli/run-command.js");
    expect(CATALOG_CLI_USAGE).toContain("check-ui");
    expect(isCatalogCommand("sync-ui")).toBe(true);
    expect(loaded.modules).toEqual([]);

    const dependencies = { cwd: process.cwd(), log: () => {}, warn: () => {}, err: () => {} };
    await expect(runCatalogCommand("sync-ui", ["--help"], dependencies)).resolves.toBe(0);
    expect(loaded.modules).toEqual(["sync-ui"]);

    await expect(runCatalogCommand("check-ui", ["--help"], dependencies)).resolves.toBe(0);
    expect(loaded.modules).toEqual(["sync-ui", "check-ui"]);

    // Positive control: the s3mini mock records a load when the module is imported.
    await import("s3mini");
    expect(loaded.modules).toEqual(["sync-ui", "check-ui", "s3mini"]);
  });
});
