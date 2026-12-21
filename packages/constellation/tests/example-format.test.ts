import { describe, expect, it } from "vitest";
import type { Entity } from "../src/index.js";
import { BLOG, BLOG_DE, GLOBAL, SHARED_DE, dnt, workspace } from "./fixtures.js";

// The template imports the package by name, which resolves to dist: run the library build first.
import { plainTextDoNotTranslate as format } from "../template/common/src/example-format.js";

const terms = (entities: Entity[]) => entities.map((e) => (e.kind === "dnt" ? e.value.term : "not-dnt"));

describe("plainTextDoNotTranslate", () => {
  const importInto = (content: string, ws = workspace(), target = BLOG_DE) => format.import?.({ content, target, workspace: ws }) ?? [];
  const exportFor = (ws = workspace()) => format.export?.({ workspace: ws, releases: [], project: "blog", locale: "de-DE" });

  it("dedupes, trims, skips blanks and handles CRLF", () => {
    const entities = importInto("  Workers \r\n\r\nR2\r\nWorkers\n\n   \nR2\n");
    expect(terms(entities)).toEqual(["Workers", "R2"]);
    expect(entities.map((e) => e.kind === "dnt" && [e.value.scope, e.value.ignoreCase, e.value.action])).toEqual([
      [BLOG_DE, undefined, "add"],
      [BLOG_DE, undefined, "add"],
    ]);
  });

  it("gives new terms distinct ids", () => {
    const ids = importInto("a\nb").map((e) => e.kind === "dnt" && e.value.id);
    expect(new Set(ids).size).toBe(2);
  });

  it("returns nothing for empty or whitespace-only content", () => {
    expect(importInto("")).toEqual([]);
    expect(importInto(" \r\n\t\n")).toEqual([]);
  });

  it("reuses ids of same-scope entries case-insensitively and ignores other scopes", () => {
    const ws = workspace({
      dnt: [
        dnt("mine", BLOG_DE, "workers"),
        dnt("other-locale", SHARED_DE, "R2"),
        dnt("other-project", BLOG, "Pages"),
        dnt("global", GLOBAL, "KV"),
        dnt("removal", BLOG_DE, "Zaraz", { action: "remove" }),
      ],
    });
    const ids = new Map(
      importInto("WORKERS\nR2\nPages\nKV\nZaraz", ws).flatMap((e) => (e.kind === "dnt" ? [[e.value.term, e.value.id] as const] : [])),
    );
    expect(ids.get("WORKERS")).toBe("mine");
    for (const term of ["R2", "Pages", "KV", "Zaraz"]) {
      expect(ids.get(term)).toBeTruthy();
      expect(["other-locale", "other-project", "global", "removal"]).not.toContain(ids.get(term));
    }
  });

  it("keeps an existing entry's matching flags on re-import", () => {
    const ws = workspace({ dnt: [dnt("mine", BLOG_DE, "Worker", { ignoreCase: true, inflections: true })] });
    const [entity] = importInto("worker\nR2", ws);
    expect(entity).toEqual({
      kind: "dnt",
      value: { id: "mine", scope: BLOG_DE, term: "worker", ignoreCase: true, inflections: true, action: "add" },
    });
  });

  it("exports the effective terms for a project and locale, one per line", () => {
    const file = exportFor(workspace({ dnt: [dnt("d1", GLOBAL, "Workers"), dnt("d2", BLOG_DE, "R2"), dnt("d3", SHARED_DE, "Pages")] }));
    expect(file?.name).toBe("blog-de-DE-do-not-translate.txt");
    expect(file?.contentType).toBe("text/plain");
    expect(file?.content.split("\n").sort()).toEqual(["", "Pages", "R2", "Workers"]);
    expect(file?.content.endsWith("\n")).toBe(true);
  });

  it("exports an empty file with no terms, and leaves out other locales", () => {
    expect(exportFor()?.content).toBe("");
    expect(exportFor(workspace({ dnt: [dnt("d1", { project: "blog", source: "all", locale: "ja-JP" }, "Workers")] }))?.content).toBe("");
  });

  it("round-trips an export back onto the same ids", () => {
    const ws = workspace({ dnt: [dnt("d2", BLOG_DE, "R2"), dnt("d1", BLOG_DE, "Workers")] });
    const ids = importInto(exportFor(ws)?.content ?? "", ws).map((e) => e.kind === "dnt" && e.value.id);
    expect(ids.sort()).toEqual(["d1", "d2"]);
  });
});
