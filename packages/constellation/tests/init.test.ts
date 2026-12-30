import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { init } from "../src/node/init.js";

// Lets one test fail init after the template is copied.
const failure = vi.hoisted(() => ({ renameAfterCopy: false }));
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    renameSync: (...args: Parameters<typeof actual.renameSync>) => {
      if (failure.renameAfterCopy) throw new Error("disk on fire");
      return actual.renameSync(...args);
    },
  };
});

const scratch = () => mkdtempSync(join(tmpdir(), "constellation-init-"));
const filesOnDisk = (directory: string) =>
  readdirSync(directory, { recursive: true, encoding: "utf8" })
    .filter((entry) => statSync(join(directory, entry)).isFile())
    .map((entry) => entry.split(sep).join("/"))
    .sort();
const manifestName = (directory: string) => (JSON.parse(readFileSync(join(directory, "package.json"), "utf8")) as { name: string }).name;
const versionIn = (manifest: string) =>
  (JSON.parse(readFileSync(new URL(manifest, import.meta.url), "utf8")) as { version: string }).version;
const version = versionIn("../package.json");
const coreVersion = versionIn("../../core/package.json");

describe("init", () => {
  it("writes the template with the name, package version and today's date filled in", () => {
    const directory = join(scratch(), "My Glossary");
    expect(init(directory)).toEqual([
      ".gitignore",
      "README.md",
      "package.json",
      "src/example-format.ts",
      "src/models.ts",
      "src/worker.ts",
      "tsconfig.json",
      "wrangler.jsonc",
    ]);
    const read = (file: string) => readFileSync(join(directory, file), "utf8");
    const manifest = JSON.parse(read("package.json")) as { name: string; dependencies: Record<string, string> };
    expect(manifest.name).toBe("my-glossary");
    expect(manifest.dependencies["@cloudflare/polystella-constellation"]).toBe(`^${version}`);
    expect(manifest.dependencies["@cloudflare/polystella-core"]).toBe(`^${coreVersion}`);
    // Uncommented, the binding would make `wrangler dev` ask a glossary-only developer to sign in to Cloudflare.
    expect(read("wrangler.jsonc")).toContain('// "ai": { "binding": "AI" },');
    expect(read("wrangler.jsonc")).toContain('// "placement": { "region":');
    expect(read("wrangler.jsonc")).toContain('"AI_PROVIDER": ""');
    expect(read("wrangler.jsonc")).toContain(`"compatibility_date": "${new Date().toISOString().slice(0, 10)}"`);
    expect(read("wrangler.jsonc")).toContain('"bucket_name": "my-glossary-snapshots"');
    // Otherwise the static assets answer both with the start page, whatever state the app is in.
    expect(read("wrangler.jsonc")).toContain('"run_worker_first": ["/api/*", "/glossaries/*", "/health", "/ready"]');
    for (const file of ["README.md", "package.json", "wrangler.jsonc", "src/worker.ts"]) expect(read(file)).not.toMatch(/\{\{/);
    expect(read("src/worker.ts")).toContain('import { workersAIModels } from "./models.js"');
    // An unset variable must reach /health and /ready, not throw before the app is made.
    for (const name of ["ADMINS", "ACCESS_AUD"]) expect(read("src/worker.ts")).toContain(`(env.${name} ?? "")`);
  });

  it("takes --name, and refuses bad names and non-empty directories", () => {
    const directory = join(scratch(), "app");
    init(directory, { name: "team-glossary" });
    expect(readFileSync(join(directory, "wrangler.jsonc"), "utf8")).toContain('"name": "team-glossary"');

    expect(() => init(join(scratch(), "x"), { name: "Bad_Name" })).toThrow(/can't be an app name/);
    expect(() => init(join(scratch(), "x"), { name: "" })).toThrow(/can't be an app name/);
    const busy = join(scratch(), "busy");
    mkdirSync(busy);
    writeFileSync(join(busy, "keep.txt"), "mine");
    expect(() => init(busy)).toThrow(/isn't empty/);
    expect(readFileSync(join(busy, "keep.txt"), "utf8")).toBe("mine");
  });

  describe("node target", () => {
    it("writes the Node app with the name and package version filled in", () => {
      const directory = join(scratch(), "My Glossary");
      expect(init(directory, { target: "node" })).toEqual([
        ".gitignore",
        "README.md",
        "env.example",
        "package.json",
        "src/anthropic-models.ts",
        "src/example-format.ts",
        "src/models.ts",
        "src/server.ts",
        "tsconfig.json",
      ]);
      const read = (file: string) => readFileSync(join(directory, file), "utf8");
      const manifest = JSON.parse(read("package.json")) as { name: string; dependencies: Record<string, string> };
      expect(manifest.name).toBe("my-glossary");
      expect(manifest.dependencies["@cloudflare/polystella-constellation"]).toBe(`^${version}`);
      expect(manifest.dependencies["@cloudflare/polystella-core"]).toBe(`^${coreVersion}`);
      expect(read("README.md")).toMatch(/^# my-glossary\n/);
      expect(read(".gitignore").split("\n")).toEqual(expect.arrayContaining(["node_modules/", "data/", ".env"]));
      expect(read("src/server.ts")).toContain('from "./example-format.ts"');
      expect(read("src/server.ts")).toContain('import { workersAIModels } from "./models.ts"');
      expect(existsSync(join(directory, "gitignore"))).toBe(false);
      for (const file of filesOnDisk(directory)) expect(read(file), file).not.toMatch(/\{\{|\}\}/);
    });

    it("refuses an unknown target and writes nothing", () => {
      const directory = join(scratch(), "x");
      expect(() => init(directory, { target: "deno" as "node" })).toThrow(/isn't a target: use workers or node/);
      expect(existsSync(directory)).toBe(false);
    });
  });

  describe("app name", () => {
    it("slugifies the directory name", () => {
      for (const [basename, slug] of [
        ["Team Glossary", "team-glossary"],
        ["my_cool__app", "my-cool-app"],
        ["--a--", "a"],
        ["A.B  C", "a-b-c"],
      ] as const) {
        const directory = join(scratch(), basename);
        init(directory);
        expect(manifestName(directory)).toBe(slug);
      }
    });

    it("throws when the directory name slugifies to nothing, and writes nothing", () => {
      const directory = join(scratch(), "___");
      expect(() => init(directory)).toThrow(/can't be an app name/);
      expect(existsSync(directory)).toBe(false);
    });

    it("accepts 53 characters and refuses 54 (the -snapshots bucket must fit R2's 63), from --name or the directory", () => {
      const ok = join(scratch(), "app");
      init(ok, { name: "a".repeat(53) });
      expect(manifestName(ok)).toBe("a".repeat(53));
      init(join(scratch(), "b".repeat(53)));
      expect(() => init(join(scratch(), "app"), { name: "a".repeat(54) })).toThrow(/can't be an app name/);
      expect(() => init(join(scratch(), "b".repeat(54)))).toThrow(/can't be an app name/);
    });

    it("refuses a leading or trailing dash in --name", () => {
      for (const name of ["-app", "app-", "-"]) expect(() => init(join(scratch(), "x"), { name })).toThrow(/can't be an app name/);
    });
  });

  describe("output", () => {
    it("refuses a path that is a file", () => {
      const file = join(scratch(), "file.txt");
      writeFileSync(file, "mine");
      expect(() => init(file, { name: "app" })).toThrow(/isn't a directory/);
      expect(readFileSync(file, "utf8")).toBe("mine");
    });

    it("cleans up when it fails after copying: removes a directory it created, empties one it found", () => {
      failure.renameAfterCopy = true;
      try {
        const created = join(scratch(), "new");
        expect(() => init(created, { name: "app" })).toThrow(/disk on fire/);
        expect(existsSync(created)).toBe(false);

        const empty = scratch();
        expect(() => init(empty, { name: "app" })).toThrow(/disk on fire/);
        expect(readdirSync(empty)).toEqual([]);
      } finally {
        failure.renameAfterCopy = false;
      }
    });

    it("returns paths with / separators", () => {
      for (const file of init(scratch(), { name: "app" })) expect(file).not.toContain("\\");
    });

    it("writes into an existing empty directory and returns exactly the files on disk", () => {
      const directory = scratch();
      const files = init(directory, { name: "app" });
      expect(files).toEqual(filesOnDisk(directory));
      expect(files).toContain(".gitignore");
      expect(files).not.toContain("gitignore");
      expect(existsSync(join(directory, "gitignore"))).toBe(false);
    });

    it("leaves no {{ or }} placeholder in any file", () => {
      const directory = scratch();
      for (const file of init(directory, { name: "app" }))
        expect(readFileSync(join(directory, file), "utf8"), file).not.toMatch(/\{\{|\}\}/);
    });
  });

  describe("cli", () => {
    const cli = fileURLToPath(new URL("../dist/node/cli.js", import.meta.url));
    const run = (...args: string[]) => spawnSync(process.execPath, [cli, ...args], { encoding: "utf8" });

    // Runs the built bin: the root test script builds the library first.
    describe("built bin", () => {
      it("prints usage and exits 0 for --help, -h and no arguments", () => {
        for (const args of [["--help"], ["-h"], []]) {
          const result = run(...args);
          expect(result.status).toBe(0);
          expect(result.stdout).toMatch(/^Usage: polystella-constellation init/);
        }
      });

      it("exits 1 for an unknown command, a missing directory, extra arguments, unknown flags and a valueless --name", () => {
        const dir = join(scratch(), "x");
        for (const args of [["frobnicate"], ["init"], ["init", "a", "b"], ["init", dir, "--bogus"], ["init", dir, "--name"]]) {
          const result = run(...args);
          expect(result.status, args.join(" ")).toBe(1);
          expect(result.stdout + result.stderr).toMatch(/Usage|can't be an app name/);
        }
        expect(existsSync(dir)).toBe(false);
      });

      it("creates the app and prints the file list", () => {
        const dir = join(scratch(), "app");
        const result = run("init", dir, "--name", "team-glossary");
        expect(result.status).toBe(0);
        expect(result.stdout).toContain(`Created ${dir}:`);
        for (const file of filesOnDisk(dir)) expect(result.stdout).toContain(`  ${file}\n`);
        expect(readFileSync(join(dir, "wrangler.jsonc"), "utf8")).toContain('"name": "team-glossary"');
      });

      it("creates the Node app with --target node", () => {
        const dir = join(scratch(), "app");
        const result = run("init", dir, "--target", "node", "--name", "team-glossary");
        expect(result.status).toBe(0);
        expect(result.stdout).toContain("  src/server.ts\n");
        expect(manifestName(dir)).toBe("team-glossary");
        expect(existsSync(join(dir, "wrangler.jsonc"))).toBe(false);
      });

      it("exits 1 for an unknown or missing --target and writes nothing", () => {
        const dir = join(scratch(), "x");
        for (const args of [
          ["init", dir, "--target", "deno"],
          ["init", dir, "--target"],
        ]) {
          const result = run(...args);
          expect(result.status, args.join(" ")).toBe(1);
          expect(result.stderr).toMatch(/--target must be workers or node/);
        }
        expect(existsSync(dir)).toBe(false);
      });

      it("exits 1 with the error message for a non-empty directory", () => {
        const dir = scratch();
        writeFileSync(join(dir, "keep.txt"), "mine");
        const result = run("init", dir);
        expect(result.status).toBe(1);
        expect(result.stderr).toMatch(/isn't empty/);
      });
    });
  });
});
