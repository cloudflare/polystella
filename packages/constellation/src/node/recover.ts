import { existsSync, readFileSync } from "node:fs";
import { userInfo } from "node:os";
import { join, resolve } from "node:path";
import { parseEnv } from "node:util";

import { newToken, sha256 } from "../server/http.js";
import { passkeys } from "../server/passkeys.js";
import { type SqlDatabase, migrate } from "../server/sql.js";
import { insertEvent } from "../server/store.js";
import { sqlite } from "./index.js";

export const RECOVERY_MS = 60 * 60_000;

export const RECOVER_USAGE = `Usage: polystella-constellation recover <admin-email>

For when an admin can't sign in. Run it on the server, in the app's folder.
Prints a recovery link that works once, for 1 hour. Creating a passkey with it
replaces that admin's old passkeys, ends their sessions and cancels their other
sign-in links. A new recovery link cancels any earlier unused one for the same admin.

Reads ORIGIN, ADMINS, DATA_DIR and SIGN_IN like the app does, from the
environment or from .env in this folder. Only runs in an interactive terminal,
so the link can't end up in a log.`;

export interface RecoveryOptions {
  email: string;
  admins: string[];
  origin: string;
  /** Who ran the command on the server, for the activity feed. */
  operator: string;
}

/**
 * Makes a single-use recovery link for an admin and cancels any earlier unused one for them. Old passkeys, sessions and
 * sign-in links stay until the link is used. The link is only returned, never stored or logged; the database keeps its hash.
 */
export async function issueRecoveryLink(db: SqlDatabase, options: RecoveryOptions): Promise<string> {
  const email = options.email.trim().toLowerCase();
  if (email === "" || !options.admins.some((admin) => admin.trim().toLowerCase() === email)) {
    throw new Error(`${email} isn't in ADMINS. Only admins can be recovered: add them to ADMINS and restart the app first.`);
  }
  const { origin } = passkeys({ origin: options.origin });
  await migrate(db);
  const token = newToken();
  const now = Date.now();
  await db.batch([
    { sql: "DELETE FROM recovery_links WHERE email = ? OR expires_at <= ?", params: [email, new Date(now).toISOString()] },
    {
      sql: "INSERT INTO recovery_links (hash, email, expires_at) VALUES (?, ?, ?)",
      params: [await sha256(token), email, new Date(now + RECOVERY_MS).toISOString()],
    },
    insertEvent({
      id: crypto.randomUUID(),
      at: new Date(now).toISOString(),
      by: "operator",
      type: "people",
      title: `The server operator made a recovery link for ${email}`,
      detail: `Run on the server as ${options.operator}. It works once, for 1 hour, and replaces any earlier recovery link for ${email}.`,
      requestId: null,
      credential: null,
    }),
  ]);
  // In the fragment, so the token never reaches server logs or Referer headers.
  return `${origin}/#recover=${token}`;
}

export interface RecoverIo {
  env: NodeJS.ProcessEnv;
  cwd: string;
  interactive: boolean;
  out(text: string): void;
  err(text: string): void;
}

/** The `recover` command. Returns the exit code. */
export async function runRecover(args: string[], io: RecoverIo): Promise<number> {
  if (args.length === 1 && (args[0] === "--help" || args[0] === "-h")) {
    io.out(RECOVER_USAGE);
    return 0;
  }
  // No override on purpose: piped or redirected output is how a link ends up in cron mail, CI logs or the journal.
  if (!io.interactive) {
    io.err("recover only runs in an interactive terminal, so the recovery link can't end up in a log. Nothing was changed.");
    return 1;
  }
  const [email, ...extra] = args;
  if (email === undefined || email.startsWith("-") || extra.length > 0) {
    io.err(RECOVER_USAGE);
    return 1;
  }

  const dotenv = join(io.cwd, ".env");
  const env = { ...(existsSync(dotenv) ? parseEnv(readFileSync(dotenv, "utf8")) : {}), ...io.env };
  if ((env.SIGN_IN || "passkeys") !== "passkeys") {
    io.err(`recover is for passkey sign-in. With SIGN_IN=${env.SIGN_IN}, your sign-in service decides who gets in.`);
    return 1;
  }
  const database = resolve(io.cwd, env.DATA_DIR || "data", "constellation.sqlite");
  if (!existsSync(database)) {
    io.err(`No Constellation database at ${database}. Run this in the app's folder, or set DATA_DIR.`);
    return 1;
  }
  let operator = "unknown";
  try {
    operator = userInfo().username;
  } catch {
    // Some containers have no user entry; the event says "unknown".
  }

  try {
    const url = await issueRecoveryLink(sqlite(database), {
      email,
      admins: (env.ADMINS ?? "").split(","),
      origin: env.ORIGIN || "http://localhost:8787",
      operator,
    });
    io.out(
      `Recovery link for ${email.trim().toLowerCase()}. It works once, for 1 hour:\n\n  ${url}\n\n` +
        "Send it to them privately. Creating a passkey with it replaces their old passkeys, ends their sessions and cancels their other sign-in links.",
    );
    return 0;
  } catch (error) {
    io.err(error instanceof Error ? error.message : String(error));
    return 1;
  }
}
