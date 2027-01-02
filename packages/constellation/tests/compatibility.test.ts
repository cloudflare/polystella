// Requests and answers saved as version 1 first answered them. A change that fails here breaks a client that works today: add
// an entry for something new, and change one only for a break that was decided, never to make it pass.
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import type { Entity } from "../src/index.js";
import { sqlite } from "../src/node/index.js";
import { type Constellation, createConstellation, memorySnapshots } from "../src/server/index.js";
import saved from "./compatibility/v1.json" with { type: "json" };
import { GLOBAL, at, project, rule, term, previewing, readingEverything } from "./fixtures.js";
import { conforming } from "./scenarios/conforming.js";

const ORIGIN = "https://constellation.test";

interface Saved {
  name: string;
  /** Whose key to send; none when absent. */
  as?: string;
  method: string;
  path: string;
  headers?: Record<string, string>;
  body?: object;
  status: number;
  /** What an answer must still hold. "<string>" and "<number>" stand for any text or number: ids, messages and counts change. */
  answer: object;
}

const create = readingEverything(previewing(conforming(createConstellation)));

describe("requests and answers of version 1", () => {
  let app: Constellation;
  /** The clock jumps past a request's time, so its answer is a 504 without waiting for it. */
  const passTime = (): void => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + 10 * 60_000);
  };
  const keys: Record<string, string> = {};

  afterEach(() => {
    vi.useRealTimers();
  });

  beforeAll(async () => {
    app = create({
      db: sqlite(),
      snapshots: memorySnapshots(),
      admins: ["inger@example.com"],
      identity: async () => ({ email: "inger@example.com" }),
      models: { available: [{ id: "alpha", price: { inputPerMillion: 1, outputPerMillion: 2 } }, { id: "slow-start" }] },
      log: () => {},
      translator: (modelId) => {
        if (modelId === "slow-start") passTime();
        return {
          modelId,
          async translate(_system, prompt, _signal, onResponse) {
            if (prompt.includes("Unreachable")) throw new Error("Down");
            if (prompt.includes("Slow")) {
              passTime();
              throw new Error("Down");
            }
            onResponse?.({ inputTokens: 100, outputTokens: 10 });
            return prompt
              .split(/^@@([^@\n]+)@@$/m)
              .slice(1)
              .flatMap((id, i, parts) => {
                if (i % 2 === 1) return [];
                const text = (parts[i + 1] ?? "").trim();
                return [`@@${id}@@\n${text.startsWith("Lose") ? "Perdu" : `FR: ${text}`}\n`];
              })
              .join("\n");
          },
        };
      },
    });
    const post = async (path: string, body: unknown) => {
      const headers = { "content-type": "application/json" };
      const response = await app.fetch(new Request(`${ORIGIN}${path}`, { method: "POST", headers, body: JSON.stringify(body) }));
      expect(response.status).toBe(200);
      return (await response.json()) as { drafts: unknown[]; key: { secret: string } };
    };
    const entities: Entity[] = [
      { kind: "project", value: project("bookshop", ["fr-FR"], { sourceLocale: "en-GB" }) },
      { kind: "rule", value: rule("r1", "tone", GLOBAL, "Be warm.", { send: "contains", terms: ["basket"] }) },
      { kind: "term", value: term("t1", at("shared", "fr-FR"), "Basket", "Panier", { ignoreCase: true, warnOnly: true }) },
    ];
    const { drafts } = await post("/api/drafts", { items: entities.map((after) => ({ after, base: null })) });
    await post("/api/publish", { drafts, note: "" });
    for (const [name, ...permissions] of [
      ["translator", "translate"],
      ["reader", "translate", "glossary:read"],
    ] as [string, ...string[]][]) {
      const grants = [{ project: "*", source: "*", locale: "*", permissions }];
      keys[name] = (await post("/api/service-accounts", { name, grants, key: { name } })).key.secret;
    }
  });

  // In order: a repeat needs the request before it.
  it.each(saved as Saved[])("$name", async ({ as, method, path, headers, body, status, answer }) => {
    const authorization = as === undefined ? {} : { authorization: `Bearer ${keys[as]}` };
    const response = await app.fetch(
      new Request(`${ORIGIN}${path}`, {
        method,
        headers: { ...(body ? { "content-type": "application/json" } : {}), ...authorization, ...headers },
        ...(body ? { body: JSON.stringify(body) } : {}),
      }),
    );
    expect(response.status).toBe(status);
    expect(response.headers.get("x-request-id")).toBeTruthy();
    const expected = JSON.parse(JSON.stringify(answer), (_key, value: unknown) =>
      value === "<string>" ? expect.any(String) : value === "<number>" ? expect.any(Number) : value,
    );
    expect(await response.json()).toMatchObject(expected as object);
  });
});
