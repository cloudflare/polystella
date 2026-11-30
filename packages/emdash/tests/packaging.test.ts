import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const read = (relative: string) => readFileSync(new URL(relative, import.meta.url), "utf8");
const manifest = JSON.parse(read("../package.json")) as {
  exports: Record<string, unknown>;
  scripts: Record<string, string>;
  peerDependencies: Record<string, string>;
};

describe("package manifest", () => {
  it("exports the agent API, OpenAPI module and OpenAPI document", () => {
    expect(Object.keys(manifest.exports)).toEqual(expect.arrayContaining(["./api", "./openapi", "./openapi.json"]));
  });

  it("copies the agent skill into dist/skills on build, and the skill exists with its name", () => {
    expect(manifest.scripts.build).toContain("../../skills/polystella-emdash-agent', 'dist/skills/polystella-emdash-agent'");
    expect(read("../../../skills/polystella-emdash-agent/SKILL.md")).toMatch(/^---\nname: polystella-emdash-agent\n/);
  });

  it("requires EmDash 1.6 or later", () => {
    expect(manifest.peerDependencies.emdash).toMatch(/^\^1\.6\./);
    expect(manifest.peerDependencies["@emdash-cms/admin"]).toMatch(/^\^1\.6\./);
  });
});
