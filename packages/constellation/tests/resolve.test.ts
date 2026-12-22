import { describe, expect, it } from "vitest";

import { type AccountGrant, type Permission, type ServiceAccount, resolveSource } from "../src/index.js";
import { project, workspace } from "./fixtures.js";

const SOURCES = [
  { id: "default", name: "Help center" },
  { id: "mobile", name: "Mobile app" },
  { id: "web", name: "Website" },
];
const ws = workspace({
  projects: { blog: project("blog", ["de-DE", "ja-JP"], { sources: SOURCES }), www: project("www", ["de-DE"]) },
});
const grant = (project: string, source: string, locale: string, permissions: Permission[] = ["translate"]): AccountGrant => ({
  project,
  source,
  locale,
  permissions,
});
const account = (grants: AccountGrant[], disabled = false): ServiceAccount => ({ id: "a", name: "CI", grants, disabled });
const resolve = (a: ServiceAccount, named: { project?: string; source?: string } = {}) => resolveSource(a, "translate", named, ws, []);

describe("resolveSource", () => {
  it("uses the only authorized project and source when the request names neither", () => {
    expect(resolve(account([grant("blog", "mobile", "de-DE")]))).toEqual({ project: "blog", source: "mobile" });
    expect(resolve(account([grant("www", "*", "*")]))).toEqual({ project: "www", source: "default" });
  });

  it("uses the project's default source among several, and refuses to choose without it", () => {
    const wide = account([grant("blog", "*", "*")]);
    expect(resolve(wide)).toEqual({ project: "blog", source: "default" });
    expect(resolve(wide, { source: "web" })).toEqual({ project: "blog", source: "web" });
    const two = account([grant("blog", "mobile", "*"), grant("blog", "web", "ja-JP")]);
    expect(resolve(two)).toBeNull();
    expect(resolve(two, { project: "blog" })).toBeNull();
    expect(resolve(two, { source: "web" })).toEqual({ project: "blog", source: "web" });
  });

  it("never falls back from a named source the account can't use", () => {
    const a = account([grant("blog", "default", "*"), grant("blog", "mobile", "*")]);
    expect(resolve(a, { source: "web" })).toBeNull();
    expect(resolve(a, { source: "nope" })).toBeNull();
  });

  it("answers a missing project, a missing source and an unauthorized one alike", () => {
    const a = account([grant("blog", "mobile", "*")]);
    const answers = [
      resolve(a, { project: "ghost" }),
      resolve(a, { project: "www" }),
      resolve(a, { project: "blog", source: "ghost" }),
      resolve(a, { project: "blog", source: "web" }),
    ];
    expect(answers).toEqual([null, null, null, null]);
  });

  it("requires the project once several are authorized, even when the source exists in only one", () => {
    const a = account([grant("blog", "mobile", "*"), grant("www", "*", "*")]);
    expect(resolve(a)).toBeNull();
    expect(resolve(a, { source: "mobile" })).toBeNull();
    expect(resolve(a, { project: "blog" })).toEqual({ project: "blog", source: "mobile" });
    expect(resolve(a, { project: "www" })).toEqual({ project: "www", source: "default" });
  });

  it("counts only grants listing the permission, and nothing for a disabled account or a deleted source", () => {
    const reader = account([grant("blog", "*", "*", ["glossary:read"])]);
    expect(resolve(reader)).toBeNull();
    expect(resolveSource(reader, "glossary:read", {}, ws, [])).toEqual({ project: "blog", source: "default" });
    expect(resolve(account([grant("blog", "*", "*")], true))).toBeNull();
    const retired = [{ project: "blog", source: "mobile" }];
    expect(resolveSource(account([grant("blog", "mobile", "*")]), "translate", {}, ws, retired)).toBeNull();
    // Shared layers and unknown projects named in grants resolve to nothing.
    expect(resolve(account([grant("shared", "*", "*"), grant("ghost", "*", "*")]))).toBeNull();
  });

  it("treats a * project grant as every project, and needs a name once several qualify", () => {
    const star = account([grant("*", "*", "*")]);
    expect(resolve(star)).toBeNull();
    expect(resolve(star, { project: "www" })).toEqual({ project: "www", source: "default" });
    expect(resolve(star, { source: "mobile" })).toBeNull();
    expect(resolve(star, { project: "blog", source: "mobile" })).toEqual({ project: "blog", source: "mobile" });
  });

  it("skips a project whose only granted source is retired, so another one becomes the only choice", () => {
    const a = account([grant("blog", "mobile", "*"), grant("www", "*", "*")]);
    const retired = [{ project: "blog", source: "mobile" }];
    expect(resolveSource(a, "translate", {}, ws, retired)).toEqual({ project: "www", source: "default" });
    expect(resolveSource(a, "translate", { project: "blog" }, ws, retired)).toBeNull();
  });

  it("never picks the project from a source name when several projects are eligible", () => {
    const a = account([grant("blog", "web", "*"), grant("www", "*", "*")]);
    expect(resolve(a, { source: "web" })).toBeNull();
    expect(resolve(a, { project: "blog", source: "web" })).toEqual({ project: "blog", source: "web" });
    expect(resolve(a, { project: "www", source: "web" })).toBeNull();
  });
});
