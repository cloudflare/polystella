import { describe, expect, it } from "vitest";

import { json } from "../src/server/http.js";
import { type Route, defineRoute } from "../src/server/operations/operation.js";
import type { RequestRecord } from "../src/server/request-log.js";
import { routeRequests } from "../src/server/routing.js";

const handle = async () => json({});
const person = { signIn: "person", handle } as const;
const get = { ...person, method: "GET" } as const;
const post = { ...person, method: "POST", body: {} } as const;

/** Sends requests to an app of `routes`, whose answer says which route it was for and with which names. */
function sendTo(routes: Route[], answer?: (request: Request) => Promise<Response>) {
  const records: RequestRecord[] = [];
  const app = routeRequests({
    routes,
    log: (record) => void records.push(record),
    answer: async (route, { request, params }) =>
      (await answer?.(request)) ?? json({ route: `${route.method} ${route.path}`, params: { ...params } }),
  });
  return async (path: string, method = "GET") => {
    const response = await app(new Request(`https://constellation.test${path}`, { method }));
    const text = await response.text();
    return {
      status: response.status,
      allow: response.headers.get("allow"),
      body: text === "" ? "" : (JSON.parse(text) as Record<string, unknown>),
      logged: records.at(-1),
    };
  };
}

describe("finding a request's route", () => {
  const send = sendTo([
    defineRoute({ ...post, path: "/drafts/discard", params: {} }),
    defineRoute({ ...get, path: "/drafts/{ref}", params: { ref: /[a-z]+:.+/g } }),
    defineRoute({ ...get, path: "/drafts", params: {} }),
    defineRoute({ ...post, path: "/drafts", params: {} }),
    defineRoute({ ...get, path: "/any/{name}", params: { name: /.*/ } }),
    defineRoute({ ...get, path: "/any/{name}/preview", params: { name: /^.+$/ } }),
    defineRoute({ ...get, path: "/one/{of}", params: { of: /a|b/ } }),
    defineRoute({ ...get, path: "/file.json", params: {} }),
  ]);
  const NOT_FOUND = { status: 404, body: { error: "Not found" }, allow: null, logged: { route: "other" } };

  it.each([
    ["/any/a%2Fb%20c", "/any/{name}", "a/b c"],
    ["/any/a%2Fb%20c/preview", "/any/{name}/preview", "a/b c"],
    ["/any/%2541", "/any/{name}", "%41"],
    ["/any/a+b", "/any/{name}", "a+b"],
    ["/any/%C3%A9", "/any/{name}", "é"],
    ["/any/a?name=b&name=c", "/any/{name}", "a"],
    ["/any/__proto__", "/any/{name}", "__proto__"],
    ["/any/:name", "/any/{name}", ":name"],
  ])("decodes the name in %s once", async (path, route, name) => {
    expect(await send(path)).toMatchObject({ status: 200, body: { route: `GET ${route}`, params: { name } }, logged: { route } });
  });

  it.each([
    ["a broken escape", "/any/%"],
    ["half an escape", "/any/a%2"],
    ["an escape that is no text", "/any/%FF"],
    ["text that ends halfway", "/any/%E0%A4%A"],
    ["a broken escape after a good one", "/any/%41%ZZ"],
    ["no name", "/any/"],
    ["an empty name", "/any//preview"],
    ["a name over two parts", "/any/a/b"],
    ["a name its pattern fits only in part", "/one/ab"],
    ["the other word with more before it", "/one/xb"],
    ["an encoded letter in a fixed part", "/%61ny/a"],
    ["another character for a dot", "/fileXjson"],
    ["a slash after it", "/drafts/"],
    ["a slash before it", "//drafts"],
    ["other capitals", "/Drafts"],
  ])("takes %s for no address at all", async (_what, path) => {
    for (const method of ["GET", "POST", "DELETE"]) expect(await send(path, method)).toMatchObject(NOT_FOUND);
  });

  it("names the methods an address has, and only when its names can exist", async () => {
    const refused = { status: 405, body: { error: "Method not allowed" } };
    expect(await send("/drafts", "DELETE")).toMatchObject({ ...refused, allow: "GET, HEAD, POST", logged: { route: "/drafts" } });
    expect(await send("/drafts/a:b", "POST")).toMatchObject({ ...refused, allow: "GET, HEAD", logged: { route: "/drafts/{ref}" } });
    // Without a colon it is no ref, so only the other route has this address.
    expect(await send("/drafts/discard")).toMatchObject({ ...refused, allow: "POST", logged: { route: "/drafts/discard" } });
    expect(await send("/drafts/discards", "POST")).toMatchObject(NOT_FOUND);
    expect(await send("/drafts/discard", "HEAD")).toMatchObject({ status: 405, allow: "POST", body: "" });
  });

  it("gives HEAD what GET gets, without the body, and logs it as HEAD", async () => {
    expect(await send("/any/a", "HEAD")).toMatchObject({ status: 200, body: "", logged: { method: "HEAD", route: "/any/{name}" } });
    expect(await send("/nope", "HEAD")).toMatchObject({ status: 404, body: "", logged: { method: "HEAD", route: "other" } });
  });

  it("refuses a very long address quickly", async () => {
    const start = performance.now();
    for (const path of [`/any/${"@".repeat(200_000)}/x`, `/one/${"a".repeat(200_000)}`, `/drafts/${"a:".repeat(100_000)}/x`]) {
      expect((await send(path)).status).toBe(404);
    }
    expect(performance.now() - start).toBeLessThan(1000);
  });
});

describe("what a route throws", () => {
  it.each([
    ["an error", new TypeError("it broke"), /^TypeError: it broke/],
    ["an error about something that isn't one", new Error("it broke", { cause: "why" }), /^Error: it broke/],
    ["a text", "secret text", /^Something that isn't an Error was thrown$/],
    ["nothing", undefined, /^Something that isn't an Error was thrown$/],
    ["an answer", new Response("secret text"), /^Something that isn't an Error was thrown$/],
    [
      "what Hono answers itself",
      Object.assign(new Error("it broke"), { getResponse: () => new Response("open", { status: 200 }) }),
      /^Error: it broke/,
    ],
  ])("%s is a 500 that says nothing", async (_what, thrown, logged) => {
    const send = sendTo([defineRoute({ ...get, path: "/x/{name}", params: { name: /.+/ } })], () => Promise.reject(thrown));
    const answer = await send("/x/secret-name?token=secret-query");
    expect(answer).toMatchObject({ status: 500, body: { error: "Something went wrong" } });
    expect(answer.logged?.error).toMatch(logged);
    // Neither what was thrown nor anything in the address.
    expect(JSON.stringify(answer)).not.toContain("secret");
  });
});
