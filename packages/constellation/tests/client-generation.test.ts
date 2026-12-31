import { execFile } from "node:child_process";
import { copyFile, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import ts from "typescript";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { changeTransport, generateClient, runForge, TRANSPORT_CHANGES } from "../scripts/generate-client.mjs";

const PACKAGE = fileURLToPath(new URL("..", import.meta.url));
const ROOT = path.join(PACKAGE, "../..");
const SCRIPT = path.join(PACKAGE, "scripts/generate-client.mjs");
const DOCUMENT = path.join(PACKAGE, "openapi.json");
const run = promisify(execFile);

let folder = "";
beforeAll(async () => {
  folder = await mkdtemp(path.join(tmpdir(), "constellation-client-test-"));
});
afterAll(async () => {
  await rm(folder, { recursive: true, force: true });
});

const at = (...parts: string[]): string => path.join(folder, ...parts);
const generate = (document: string, out: string, env: NodeJS.ProcessEnv = {}) =>
  run(process.execPath, [SCRIPT, document, out], { env: { ...process.env, ...env } });

async function filesOf(out: string): Promise<[string, Buffer][]> {
  const entries = await readdir(out, { recursive: true, withFileTypes: true });
  const files = entries.filter((entry) => entry.isFile()).map((entry) => path.join(entry.parentPath, entry.name));
  return Promise.all(files.sort().map(async (file): Promise<[string, Buffer]> => [path.relative(out, file), await readFile(file)]));
}

describe("generating the client", () => {
  it("writes the same files, byte for byte, from the same document", async () => {
    await generate(DOCUMENT, at("first"));
    // One folder that doesn't exist yet and one that is there but empty: both are accepted.
    await mkdir(at("second"));
    await generate(DOCUMENT, at("second"));
    const first = await filesOf(at("first"));
    expect(first.map(([name]) => name)).toContain(path.join("_", "transport.ts"));
    expect(await filesOf(at("second"))).toEqual(first);
  });

  it("imports nothing from outside the client", async () => {
    generateClient(DOCUMENT, at("imports"));
    const outside: string[] = [];
    for (const [name, content] of await filesOf(at("imports"))) {
      for (const { fileName } of ts.preProcessFile(content.toString(), true, true).importedFiles) {
        const inside = fileName.startsWith(".") && !path.join(path.dirname(name), fileName).startsWith("..");
        if (!inside) outside.push(`${name}: ${fileName}`);
      }
    }
    expect(outside).toEqual([]);
  });

  it("refuses a folder that already has files, and leaves them", async () => {
    generateClient(DOCUMENT, at("used"));
    await writeFile(at("used", "client.ts"), "mine");
    await expect(generate(DOCUMENT, at("used"))).rejects.toMatchObject({ stderr: expect.stringContaining("isn't empty") });
    expect(await readFile(at("used", "client.ts"), "utf8")).toBe("mine");
  });

  it.each(["date-time", "date"])("fails on format: %s anywhere in the document, and writes nothing", async (format) => {
    const document = JSON.parse(await readFile(DOCUMENT, "utf8")) as { components: { schemas: Record<string, unknown> } };
    const nested = { type: "array", items: { anyOf: [{ type: "string", format }] } };
    document.components.schemas.Later = { type: "object", properties: { when: nested } };
    await writeFile(at(`${format}.json`), JSON.stringify(document));
    await expect(generate(at(`${format}.json`), at(`${format}-client`))).rejects.toMatchObject({
      stderr: expect.stringContaining(`#/components/schemas/Later/properties/when/items/anyOf/0 (${format})`),
    });
    await expect(readdir(at(`${format}-client`))).rejects.toThrow("ENOENT");
  });

  it("says why Forge failed, and writes nothing", async () => {
    await writeFile(at("broken.json"), JSON.stringify({ openapi: "2.0" }));
    await expect(generate(at("broken.json"), at("broken-client"))).rejects.toMatchObject({
      stderr: expect.stringContaining("Forge failed"),
    });
    await expect(readdir(at("broken-client"))).rejects.toThrow("ENOENT");
  });

  // Windows needs extra rights to make a link.
  it.skipIf(process.platform === "win32")("works when run through a link", async () => {
    await symlink(SCRIPT, at("linked.mjs"));
    await run(process.execPath, [at("linked.mjs"), DOCUMENT, at("linked-client")]);
    expect(await readdir(at("linked-client"))).toContain("client.ts");
  });

  // Windows can't run a script as Forge's binary.
  it.skipIf(process.platform === "win32")("fails when Forge writes another transport.ts, and writes nothing", async () => {
    const forge = `#!/usr/bin/env node
const fs = require("node:fs");
const out = process.argv[process.argv.indexOf("--out") + 1];
fs.mkdirSync(out + "/_", { recursive: true });
fs.writeFileSync(out + "/_/transport.ts", "export class Transport {}");
`;
    await writeFile(at("other-forge"), forge, { mode: 0o755 });
    await expect(generate(DOCUMENT, at("other-client"), { FORGE_BINARY: at("other-forge") })).rejects.toMatchObject({
      stderr: expect.stringContaining("expected the required `token` option once, found it 0 times"),
    });
    await expect(readdir(at("other-client"))).rejects.toThrow("ENOENT");
  });

  it.skipIf(process.platform === "win32")("doesn't overwrite a file that appears while it generates", async () => {
    runForge(DOCUMENT, at("real"));
    await mkdir(at("raced"));
    // A Forge that does its work, while something else writes into the folder.
    const forge = `#!/usr/bin/env node
const fs = require("node:fs");
fs.cpSync(${JSON.stringify(at("real"))}, process.argv[process.argv.indexOf("--out") + 1], { recursive: true });
fs.writeFileSync(${JSON.stringify(at("raced", "client.ts"))}, "mine");
`;
    await writeFile(at("racing-forge"), forge, { mode: 0o755 });
    await expect(generate(DOCUMENT, at("raced"), { FORGE_BINARY: at("racing-forge") })).rejects.toMatchObject({
      stderr: expect.stringContaining("isn't empty"),
    });
    expect(await readdir(at("raced"))).toEqual(["client.ts"]);
    expect(await readFile(at("raced", "client.ts"), "utf8")).toBe("mine");
  });

  it("says so when Forge has no binary for the platform", async () => {
    const otherPlatform = `data:text/javascript,${encodeURIComponent('Object.defineProperty(process,"platform",{value:"sunos"})')}`;
    await expect(generate(DOCUMENT, at("sunos"), { FORGE_BINARY: "", NODE_OPTIONS: `--import=${otherPlatform}` })).rejects.toMatchObject({
      stderr: expect.stringContaining(`could not find platform package @cloudflare/forge-sunos-${process.arch}`),
    });
  });
});

describe("the changes to Forge's transport.ts", () => {
  let original = "";
  beforeAll(async () => {
    runForge(DOCUMENT, at("unchanged"));
    original = await readFile(at("unchanged", "_", "transport.ts"), "utf8");
  });

  it("makes each of them", () => {
    const changed = changeTransport(original);
    for (const { replacement } of TRANSPORT_CHANGES) expect(changed).toContain(replacement);
  });

  it.each(TRANSPORT_CHANGES)("fails, naming $name, when that text is altered, gone or there twice", ({ name, expected }) => {
    for (const altered of [
      original.replace(expected, expected.replace(/token|Headers/, "Other")),
      original.replace(expected, ""),
      original.replace(expected, expected + expected),
    ]) {
      expect(altered).not.toBe(original);
      expect(() => changeTransport(altered)).toThrow(`expected ${name} once`);
    }
  });

  it.each(["headers.set('x-api-key', this.#options.token);", "headers.set('Authorization', other);", "let later: HeadersInit;"])(
    "fails on a line no change covers: %s",
    (line) => {
      expect(() => changeTransport(`${original}\n${line}\n`)).toThrow(line);
    },
  );
});

describe("the client's types", () => {
  /** What the client's users write, with mistakes the compiler has to see. */
  const USAGE = `
import { ApiError, createClient, type TranslateRequest, type TranslateResponse, type TranslationFailed, type TranslationProblem } from "./client/index.js";
import type { CreateClient } from "./client-types.js";

export const asTested: CreateClient = createClient;
// The API adds codes, so the types must take one that isn't known yet.
export const laterProblem: TranslationProblem["code"] = "A_LATER_CODE";
export const laterRefusal: TranslateResponse["code"] = "A_LATER_CODE";

// How the package guide reads a failed request.
export function read(error: unknown): (string | null | undefined)[] {
  if (!(error instanceof ApiError)) return [];
  const retryAfter = error.response.headers.get("retry-after");
  const body = error.details;
  if (typeof body === "object" && body !== null) {
    if ("results" in body && typeof body.results === "object" && body.results !== null) {
      const { code, results } = body as TranslationFailed;
      return [retryAfter, code, ...Object.values(results).flatMap((result) => result.errors.map((problem) => problem.segment))];
    } else if ("code" in body && typeof body.code === "string") {
      return [retryAfter, body.code];
    }
  }
  return [retryAfter];
}

export async function use(fetcher: typeof fetch, signal: AbortSignal): Promise<string | null | undefined> {
  const client = createClient({ baseUrl: "https://constellation.test", fetch: fetcher });
  createClient({ baseUrl: "https://constellation.test", token: undefined, headers: { "x-team": "docs" } });
  const request: TranslateRequest = { content: "Hi", targetLocales: ["de-DE"] };
  try {
    const answer: TranslateResponse = await client.translate(request, { signal, headers: { "Idempotency-Key": "k" } });
    // @ts-expect-error targetLocales is required.
    await client.translate({ content: "Hi" });
    // @ts-expect-error baseUrl is required.
    createClient({ token: "secret" });
    return answer.results["de-DE"]?.status;
  } catch (error) {
    if (error instanceof ApiError) return error.response.headers.get("retry-after");
    throw error;
  }
}
`;
  const environments = [
    {
      name: "Node, without the DOM",
      // Node's own resolution refuses an import that only a bundler would find.
      resolution: { module: ts.ModuleKind.NodeNext, moduleResolution: ts.ModuleResolutionKind.NodeNext },
      lib: ["lib.esnext.d.ts"],
      types: ["node"],
      proof: "export const env = process.env;\n// @ts-expect-error No DOM.\nexport const page = document;\n",
    },
    {
      name: "workerd",
      lib: ["lib.esnext.d.ts"],
      types: [],
      proof: "export const pair = new WebSocketPair();\n// @ts-expect-error No Node.\nexport const env = process.env;\n",
    },
    {
      name: "a browser, without Node",
      lib: ["lib.esnext.d.ts", "lib.dom.d.ts", "lib.dom.iterable.d.ts"],
      types: [],
      proof: "export const page = document;\n// @ts-expect-error No Node.\nexport const env = process.env;\n",
    },
  ];

  beforeAll(async () => {
    generateClient(DOCUMENT, at("typed", "client"));
    await copyFile(path.join(PACKAGE, "tests/scenarios/client-types.ts"), at("typed", "client-types.ts"));
    await writeFile(at("typed", "package.json"), JSON.stringify({ type: "module" }));
    // The root's Wrangler writes the types of the workerd that the workerd tests run on.
    const wrangler = path.join(path.dirname(createRequire(path.join(ROOT, "package.json")).resolve("wrangler/package.json")), "bin");
    const config = path.join(ROOT, "tests/workerd/fixture/wrangler.jsonc");
    const args = [path.join(wrangler, "wrangler.js"), "types", at("typed", "workerd.d.ts"), "--include-env=false", "--config", config];
    await run(process.execPath, args, { cwd: at("typed"), env: { ...process.env, WRANGLER_SEND_METRICS: "false" } });
  }, 60_000);

  it.each(environments)(
    "type-check strictly for $name",
    async ({ name, resolution, lib, types, proof }) => {
      const usage = at("typed", `${name.replace(/\W+/g, "-")}.ts`);
      await writeFile(usage, USAGE + proof);
      const base = ts.readConfigFile(path.join(ROOT, "tsconfig.base.json"), (file) => ts.sys.readFile(file));
      const { options } = ts.parseJsonConfigFileContent(base.config, ts.sys, ROOT);
      const roots = name === "workerd" ? [usage, at("typed", "workerd.d.ts")] : [usage];
      const program = ts.createProgram(roots, {
        ...options,
        ...resolution,
        lib,
        types,
        typeRoots: [path.join(PACKAGE, "node_modules/@types")],
      });
      const problems = ts.getPreEmitDiagnostics(program).map(({ file, messageText }) => {
        return `${file?.fileName ?? ""}: ${ts.flattenDiagnosticMessageText(messageText, "\n")}`;
      });
      expect(options.strict && options.exactOptionalPropertyTypes).toBe(true);
      expect(program.getSourceFiles().some(({ fileName }) => fileName.endsWith("/client/_/transport.ts"))).toBe(true);
      expect(problems).toEqual([]);
    },
    30_000,
  );
});
