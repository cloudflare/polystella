import { HttpError } from "./parse.js";
import type { SqlDatabase } from "./sql.js";

export interface DatabaseSize {
  usedBytes: number;
  /** The deployment's `maxDatabaseBytes`; null when it sets none. */
  maxBytes: number | null;
  /** Never true without a maximum. */
  almostFull: boolean;
}

const ALMOST_FULL = 0.8;
const WARN_EVERY_MS = 24 * 3_600_000;
/** Catches a value meant as MB or GB. */
const MIN_MAX_BYTES = 1_000_000;

/** Reads how full `db` is, against the deployment's maximum. Throws on a bad one, so it stops the app at startup. */
export function databaseSize(db: SqlDatabase, maxBytes: number | undefined) {
  if (maxBytes !== undefined && !(Number.isSafeInteger(maxBytes) && maxBytes >= MIN_MAX_BYTES))
    throw new Error(`[constellation] maxDatabaseBytes must be a whole number of bytes, at least ${MIN_MAX_BYTES}`);
  let warnedAt = 0;

  /** Null when the size isn't known, which must never look like an empty database. */
  function read(): DatabaseSize | null {
    let usedBytes: number | undefined;
    try {
      usedBytes = db.usedBytes?.();
    } catch {
      // Only for show: the request it is read for already has its answer.
    }
    if (usedBytes === undefined || !(usedBytes > 0)) return null;
    return { usedBytes, maxBytes: maxBytes ?? null, almostFull: maxBytes !== undefined && usedBytes >= maxBytes * ALMOST_FULL };
  }

  return {
    read,
    /** Prints a line when the database is almost full, at most once a day for each running copy of the app. */
    warn(): void {
      if (maxBytes === undefined || Date.now() - warnedAt < WARN_EVERY_MS) return;
      const size = read();
      if (!size?.almostFull) return;
      warnedAt = Date.now();
      console.error(
        `The database is almost full: ${size.usedBytes} of ${maxBytes} bytes (maxDatabaseBytes). When it is full, nobody can save or publish`,
      );
    },
  };
}

export const NO_ROOM_LEFT =
  "Constellation has no room left, so this wasn't saved. Discard drafts nobody needs, or ask an admin to make room.";

// SQLite's text, which D1 passes on, then D1's own two: https://developers.cloudflare.com/d1/observability/debug-d1/#list-of-d1_errors
const NO_ROOM =
  /^(?:D1_ERROR: )?(?:database or disk is full|Exceeded maximum DB size|Your account has exceeded D1.s maximum account storage limit)/;

/** Whether the database, its account or the disk under the app is full, and nothing else is wrong. */
export function isOutOfRoom(error: unknown): boolean {
  if (!(error instanceof Error) || error instanceof HttpError) return false;
  // How Node names a full disk, when a release's file no longer fits.
  return NO_ROOM.test(error.message) || ("code" in error && error.code === "ENOSPC");
}
