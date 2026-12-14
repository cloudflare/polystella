import { describe, expect, it, vi } from "vitest";

const loaded = vi.hoisted(() => ({ handlers: [] as string[] }));

for (const handler of ["check-ui", "sync-ui", "translate-ui"]) {
  vi.doMock(`../../src/cli/${handler}.js`, async (importOriginal) => {
    loaded.handlers.push(handler);
    return importOriginal();
  });
}

describe("catalog command lazy loading", () => {
  it("loads only the requested handler, and only when it runs", async () => {
    const { CATALOG_CLI_USAGE, isCatalogCommand, runCatalogCommand } = await import("../../src/cli/run-command.js");
    expect(CATALOG_CLI_USAGE).toContain("check-ui");
    expect(isCatalogCommand("sync-ui")).toBe(true);
    expect(loaded.handlers).toEqual([]);

    const dependencies = { cwd: process.cwd(), log: () => {}, warn: () => {}, err: () => {} };
    await expect(runCatalogCommand("sync-ui", ["--help"], dependencies)).resolves.toBe(0);
    expect(loaded.handlers).toEqual(["sync-ui"]);
  });
});
