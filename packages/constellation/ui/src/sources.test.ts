import { describe, expect, it } from "vitest";

import { at, project } from "../../tests/fixtures.js";
import { openParts, partOf } from "./sources";

describe("openParts", () => {
  const draft = { projects: { blog: project("blog", ["de-DE", "ja-JP"]), empty: project("empty", []) } };

  it("opens one glossary for each language of all of them, only where they're side by side", () => {
    const all = at("blog", "global");
    expect(openParts("terms", all, draft)).toEqual([partOf(at("blog", "de-DE")), partOf(at("blog", "ja-JP"))]);
    expect(openParts("rules", all, draft)).toEqual([partOf(all)]);
    expect(openParts("projects", all, draft)).toEqual([]);
  });

  it("opens the project's own layers when it has no languages, so nothing waits for good", () => {
    const all = at("empty", "global");
    expect(openParts("terms", all, draft)).toEqual([partOf(all)]);
  });
});
