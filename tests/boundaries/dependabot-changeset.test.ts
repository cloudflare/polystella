import { describe, expect, it } from "vitest";

import { changesetFor, planChangeset } from "../../scripts/dependabot-changeset.mjs";

interface Manifest {
  name: string;
  private?: boolean;
  dependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
}

const PULL = { number: 189, base: { sha: "base" }, head: { sha: "head" } };

function plan(files: Array<{ filename: string; status: string }>, contents: Record<string, Manifest> = {}) {
  const github = {
    rest: {
      repos: {
        compareCommitsWithBasehead: async () => ({ data: { files, merge_base_commit: { sha: "merge-base" } } }),
        getContent: async ({ path, ref }: { path: string; ref: string }) => ({ data: JSON.stringify(contents[`${ref}:${path}`]) }),
      },
    },
  };
  return planChangeset({ github, owner: "cloudflare", repo: "polystella", pull: PULL });
}

describe("changesetFor", () => {
  it("patches each package whose installed dependencies changed and lists each update once", () => {
    const before = { dependencies: { acorn: "^8.19.0", yaml: "^2.0.0" }, peerDependencies: { astro: "^7.0.0" } };
    const after = { dependencies: { acorn: "^8.19.2", yaml: "^2.0.0" }, peerDependencies: { astro: "^7.0.0" } };
    expect(
      changesetFor([
        { before: { name: "b", ...before }, after: { name: "b", ...after } },
        { before: { name: "a", ...before }, after: { name: "a", ...after, peerDependencies: { astro: "^7.5.0" } } },
      ]),
    ).toBe('---\n"a": patch\n"b": patch\n---\n\nUpdate runtime dependencies: `acorn` to ^8.19.2, `astro` to ^7.5.0.\n');
  });

  it("counts a newly added runtime dependency and ignores the dev-only package in the same update", () => {
    expect(
      changesetFor([
        { before: { name: "a", dependencies: {} }, after: { name: "a", optionalDependencies: { sharp: "^1.0.0" } } },
        { before: { name: "b", devDependencies: { vitest: "^5.0.0" } }, after: { name: "b", devDependencies: { vitest: "^5.1.0" } } },
      ]),
    ).toBe('---\n"a": patch\n---\n\nUpdate runtime dependencies: `sharp` to ^1.0.0.\n');
  });

  it("is empty when only development dependencies changed", () => {
    const before = { name: "a", devDependencies: { vitest: "^5.0.0" } };
    expect(changesetFor([{ before, after: { name: "a", devDependencies: { vitest: "^5.1.0" } } }])).toBe("---\n---\n");
  });
});

describe("planChangeset", () => {
  const manifest = { filename: "packages/astro/package.json", status: "modified" };
  const contents = {
    "merge-base:packages/astro/package.json": { name: "astro", dependencies: { acorn: "1" } },
    "head:packages/astro/package.json": { name: "astro", dependencies: { acorn: "2" } },
  };

  it("names the file after the pull request and compares against the merge base", async () => {
    expect(await plan([manifest], contents)).toEqual({
      path: ".changeset/dependabot-189.md",
      content: '---\n"astro": patch\n---\n\nUpdate runtime dependencies: `acorn` to 2.\n',
    });
  });

  it("leaves a pull request that already adds a changeset alone", async () => {
    expect(await plan([manifest, { filename: ".changeset/update-acorn.md", status: "added" }], contents)).toBeNull();
  });

  it("adds nothing when no public package manifest changed", async () => {
    expect(await plan([{ filename: "package.json", status: "modified" }])).toBeNull();
    expect(
      await plan([{ filename: "packages/constellation/package.json", status: "modified" }], {
        "head:packages/constellation/package.json": { name: "constellation", private: true, dependencies: { hono: "2" } },
      }),
    ).toBeNull();
  });

  it("only counts a newly added changeset, not a modified or removed one", async () => {
    const files = [manifest, { filename: ".changeset/old.md", status: "modified" }, { filename: ".changeset/gone.md", status: "removed" }];
    expect((await plan(files, contents))?.path).toBe(".changeset/dependabot-189.md");
  });

  it("ignores nested manifests and leaves private packages out of a mixed update", async () => {
    const result = await plan(
      [
        manifest,
        { filename: "packages/astro/fixtures/package.json", status: "modified" },
        { filename: "playgrounds/site/package.json", status: "modified" },
        { filename: "packages/constellation/package.json", status: "modified" },
      ],
      { ...contents, "head:packages/constellation/package.json": { name: "constellation", private: true, dependencies: { hono: "2" } } },
    );
    expect(result?.content).toBe('---\n"astro": patch\n---\n\nUpdate runtime dependencies: `acorn` to 2.\n');
  });
});
