import { describe, it, expect } from "vitest";
import { computeSourceHash } from "../../src/storage/hash.js";

const baseInput = {
  body: "# Hello\n\nA paragraph.\n",
  frontmatter: { title: "Hello", year: 2025 },
  glossaryHash: "g0",
  modelId: "@cf/meta/llama-3.1-8b-instruct",
};

describe("computeSourceHash", () => {
  it("returns a 64-char lowercase hex sha256", () => {
    const hash = computeSourceHash(baseInput);
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
  });

  it("is deterministic for identical inputs", () => {
    expect(computeSourceHash(baseInput)).toBe(computeSourceHash(baseInput));
  });

  it("is stable across reorderings of frontmatter keys", () => {
    const a = computeSourceHash({
      ...baseInput,
      frontmatter: { title: "Hello", year: 2025 },
    });
    const b = computeSourceHash({
      ...baseInput,
      frontmatter: { year: 2025, title: "Hello" },
    });
    expect(a).toBe(b);
  });

  it("is stable across reorderings of nested frontmatter keys", () => {
    const a = computeSourceHash({
      ...baseInput,
      frontmatter: { meta: { author: "Ada", date: "2025-01-01" } },
    });
    const b = computeSourceHash({
      ...baseInput,
      frontmatter: { meta: { date: "2025-01-01", author: "Ada" } },
    });
    expect(a).toBe(b);
  });

  it("is sensitive to body changes (even whitespace)", () => {
    const a = computeSourceHash(baseInput);
    const b = computeSourceHash({ ...baseInput, body: baseInput.body + " " });
    expect(a).not.toBe(b);
  });

  it("is sensitive to frontmatter value changes", () => {
    const a = computeSourceHash(baseInput);
    const b = computeSourceHash({
      ...baseInput,
      frontmatter: { ...baseInput.frontmatter, title: "Hello!" },
    });
    expect(a).not.toBe(b);
  });

  it("is sensitive to glossaryHash changes (per-locale invalidation)", () => {
    const a = computeSourceHash(baseInput);
    const b = computeSourceHash({ ...baseInput, glossaryHash: "g1" });
    expect(a).not.toBe(b);
  });

  it("is sensitive to model id changes (per-locale invalidation)", () => {
    const a = computeSourceHash(baseInput);
    const b = computeSourceHash({
      ...baseInput,
      modelId: "@cf/qwen/qwen2.5-7b-instruct",
    });
    expect(a).not.toBe(b);
  });

  it("keeps the historical hash when policyHash is omitted", () => {
    const implicit = computeSourceHash(baseInput);
    const alsoImplicit = computeSourceHash({ ...baseInput, policyHash: undefined });

    expect(implicit).toBe(alsoImplicit);
  });

  it("is sensitive to optional extraction policy hash changes", () => {
    const a = computeSourceHash({ ...baseInput, policyHash: "policy-a" });
    const b = computeSourceHash({ ...baseInput, policyHash: "policy-b" });

    expect(a).not.toBe(b);
  });

  it("pins the exact cache-key bytes", () => {
    // Changing either value invalidates every cached translation (Invariant 1).
    const input = {
      ...baseInput,
      frontmatter: { title: "Hello", tags: ["a", { z: 1, a: null }], meta: { skip: undefined, b: true, a: 2.5 } },
    };
    expect(computeSourceHash(input)).toBe("29c644cc048d9a85e08831ac6cc3f5a7db2436fad82a07c8c2c7ec98ff4b2699");
    expect(computeSourceHash({ ...input, policyHash: "policy-a" })).toBe(
      "1a8fb0ac8c0bab4876fc2008b19784ac1d2deccd1c3ce4fee4ea428b25bffdc9",
    );
  });

  it("treats segment boundaries unambiguously (length-prefixing)", () => {
    // If we just concatenated body + frontmatter + glossary + model, then
    // moving content between adjacent segments would yield the same hash.
    // Length-prefixing must prevent that.
    const a = computeSourceHash({
      body: "ab",
      frontmatter: { x: "cd" },
      glossaryHash: "ef",
      modelId: "gh",
    });
    const b = computeSourceHash({
      body: "abc",
      frontmatter: { x: "d" },
      glossaryHash: "ef",
      modelId: "gh",
    });
    expect(a).not.toBe(b);
  });
});
