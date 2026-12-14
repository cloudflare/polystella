#!/usr/bin/env node
import process from "node:process";
import { TARGETS, init } from "./init.js";

const USAGE = `Usage: polystella-constellation init <directory> [--target <workers|node>] [--name <app-name>]

Writes a Constellation app into <directory>, ready to adapt:
  --target workers  Cloudflare Workers with D1, R2 and Access (default)
  --target node     A Node 24 server with SQLite, files on disk, and passkey or Access sign-in

       polystella-constellation recover <admin-email>

On a Node server, makes a one-time link for an admin who can't sign in. See recover --help.`;

const [command, ...args] = process.argv.slice(2);
if (command === "recover") {
  // Loaded only here: it pulls in node:sqlite, which init must not need on older Node versions.
  const { runRecover } = await import("./recover.js");
  process.exitCode = await runRecover(args, {
    env: process.env,
    cwd: process.cwd(),
    interactive: Boolean(process.stdin.isTTY && process.stdout.isTTY),
    out: (text) => console.log(text),
    err: (text) => console.error(text),
  });
} else if (command !== "init") {
  console.log(USAGE);
  process.exit(command === undefined || command === "--help" || command === "-h" ? 0 : 1);
} else {
  runInit();
}

function runInit(): void {
  let directory: string | undefined;
  let name: string | undefined;
  let target: (typeof TARGETS)[number] = "workers";
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--name") name = args[++i] ?? "";
    else if (arg === "--target") {
      const value = args[++i];
      const known = TARGETS.find((t) => t === value);
      if (known === undefined) {
        console.error(`--target must be ${TARGETS.join(" or ")}\n\n${USAGE}`);
        process.exit(1);
      }
      target = known;
    } else if (arg?.startsWith("-") || directory !== undefined) {
      console.error(`Unexpected ${arg}\n\n${USAGE}`);
      process.exit(1);
    } else directory = arg;
  }
  if (directory === undefined) {
    console.error(USAGE);
    process.exit(1);
  }

  try {
    const files = init(directory, { name, target });
    console.log(
      `Created ${directory}:\n${files.map((file) => `  ${file}`).join("\n")}\n\nNext: open ${directory}/README.md and follow "Set up".`,
    );
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
