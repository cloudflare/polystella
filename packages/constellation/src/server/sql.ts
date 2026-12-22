export type SqlValue = string | number | null;
export type SqlRow = Record<string, SqlValue>;

export interface SqlStatement {
  sql: string;
  params?: SqlValue[];
}

/** The database Constellation needs: SQLite dialect, `?` placeholders. */
export interface SqlDatabase {
  all(sql: string, params?: SqlValue[]): Promise<SqlRow[]>;
  /** Runs every statement or none, in order. */
  batch(statements: SqlStatement[]): Promise<void>;
}

/** The error message the database raises when a request was already settled. */
export const SETTLED = "constellation: request already settled";
export const TOO_MANY_REQUESTS = "constellation: too many requests";
/** The error message the database raises when a credential was already revoked. */
export const REVOKED = "constellation: credential already revoked";

const MIGRATIONS: string[][] = [
  [
    `CREATE TABLE IF NOT EXISTS entities (ref TEXT PRIMARY KEY, position INTEGER NOT NULL, entity TEXT NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS drafts (ref TEXT PRIMARY KEY, id TEXT NOT NULL, scope TEXT NOT NULL, before TEXT, after TEXT, by TEXT NOT NULL, at TEXT NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS releases (site TEXT NOT NULL, number INTEGER NOT NULL, locales TEXT NOT NULL, note TEXT NOT NULL, by TEXT NOT NULL, at TEXT NOT NULL, snapshot TEXT NOT NULL, PRIMARY KEY (site, number))`,
    `CREATE TABLE IF NOT EXISTS people (email TEXT PRIMARY KEY, name TEXT NOT NULL, grants TEXT NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS delivery (site TEXT PRIMARY KEY, token_hash TEXT, pin INTEGER, fetched_at TEXT, fetched_release INTEGER)`,
    `CREATE TABLE IF NOT EXISTS requests (id TEXT PRIMARY KEY, by TEXT NOT NULL, at TEXT NOT NULL, note TEXT NOT NULL, changes TEXT NOT NULL, status TEXT NOT NULL, settled_by TEXT, settled_at TEXT, comment TEXT NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS events (id TEXT PRIMARY KEY, at TEXT NOT NULL, by TEXT NOT NULL, type TEXT NOT NULL, title TEXT NOT NULL, detail TEXT NOT NULL, request_id TEXT)`,
    `CREATE INDEX IF NOT EXISTS events_at ON events (at)`,
  ],
  [
    // Settling twice at once (approve and withdraw) must fail inside the batch, not after a read.
    `CREATE TRIGGER IF NOT EXISTS requests_settle_once BEFORE UPDATE OF status ON requests WHEN OLD.status <> 'pending'
     BEGIN SELECT RAISE(ABORT, '${SETTLED}'); END`,
  ],
  [
    // Built-in sign-in. Sessions, links and challenges store only hashes or single-use values, never reusable secrets.
    `CREATE TABLE IF NOT EXISTS passkeys (id TEXT PRIMARY KEY, email TEXT NOT NULL, public_key TEXT NOT NULL, algorithm INTEGER NOT NULL, counter INTEGER NOT NULL, created_at TEXT NOT NULL, used_at TEXT)`,
    `CREATE INDEX IF NOT EXISTS passkeys_email ON passkeys (email)`,
    `CREATE TABLE IF NOT EXISTS sessions (hash TEXT PRIMARY KEY, email TEXT NOT NULL, expires_at TEXT NOT NULL)`,
    `CREATE INDEX IF NOT EXISTS sessions_email ON sessions (email)`,
    `CREATE TABLE IF NOT EXISTS sign_in_links (hash TEXT PRIMARY KEY, email TEXT NOT NULL, expires_at TEXT NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS challenges (challenge TEXT PRIMARY KEY, purpose TEXT NOT NULL, email TEXT, name TEXT, link TEXT, expires_at TEXT NOT NULL)`,
  ],
  [
    // Made only by the operator's recover command. Kept apart from sign_in_links so neither kind can stand in for the other.
    `CREATE TABLE IF NOT EXISTS recovery_links (hash TEXT PRIMARY KEY, email TEXT NOT NULL, expires_at TEXT NOT NULL)`,
  ],
  [
    // Columns only: existing installs keep "site" in stored JSON. Constellation is unreleased, so installations start fresh.
    `ALTER TABLE releases RENAME COLUMN site TO project`,
    `ALTER TABLE delivery RENAME COLUMN site TO project`,
  ],
  [
    // Deleted content source ids, which bundle URLs may have named. Kept by the server, never by editable entries.
    `CREATE TABLE IF NOT EXISTS retired_sources (project TEXT NOT NULL, source TEXT NOT NULL, PRIMARY KEY (project, source))`,
    // One row per publish. Two publishes checked against the same state take the same number, so the later one writes nothing.
    `CREATE TABLE IF NOT EXISTS publishes (number INTEGER PRIMARY KEY)`,
  ],
  [
    // Review flags on edited entries and off markers whose parent changed. Raised by publishes, never by drafts.
    `CREATE TABLE IF NOT EXISTS reviews (ref TEXT PRIMARY KEY, reason TEXT NOT NULL, at TEXT NOT NULL)`,
  ],
  [
    // What a request would publish when it was made, so approving can tell when inherited entries moved under it.
    `ALTER TABLE requests ADD COLUMN preview TEXT NOT NULL DEFAULT ''`,
  ],
  [
    // Machine callers, kept when disabled so history keeps their names. Only a token's SHA-256 is stored.
    `CREATE TABLE IF NOT EXISTS service_accounts (id TEXT PRIMARY KEY, name TEXT NOT NULL, grants TEXT NOT NULL, disabled INTEGER NOT NULL DEFAULT 0, token_hash TEXT UNIQUE)`,
    // Project tokens became service accounts with glossary:read; installations start fresh.
    `ALTER TABLE delivery DROP COLUMN token_hash`,
    // State reads load pending and recent requests in full, so one token can't fill them, even by withdrawing and resubmitting.
    // Settling (an upsert) isn't counted.
    `CREATE INDEX IF NOT EXISTS requests_by_account ON requests (by, status, at)`,
    `CREATE TRIGGER IF NOT EXISTS requests_service_account_cap BEFORE INSERT ON requests
     WHEN NEW.by LIKE 'service-account:%' AND NOT EXISTS (SELECT 1 FROM requests WHERE id = NEW.id)
       AND (SELECT COUNT(*) FROM requests WHERE by = NEW.by
            AND (status = 'pending' OR at > strftime('%Y-%m-%dT%H:%M:%fZ', NEW.at, '-1 hour'))) >= 20
     BEGIN SELECT RAISE(ABORT, '${TOO_MANY_REQUESTS}'); END`,
  ],
  [
    // Several named keys and linked machine identities per service account, revoked rather than deleted. Keys are stored as SHA-256.
    `CREATE TABLE IF NOT EXISTS credentials (id TEXT PRIMARY KEY, account TEXT NOT NULL, kind TEXT NOT NULL, name TEXT NOT NULL, secret_hash TEXT UNIQUE, subject TEXT, created_at TEXT NOT NULL, created_by TEXT NOT NULL, last_used_at TEXT, expires_at TEXT, revoked_at TEXT, revoked_by TEXT)`,
    // A machine identity acts for one account at a time; once revoked, it can be linked again.
    `CREATE UNIQUE INDEX IF NOT EXISTS credentials_subject ON credentials (subject) WHERE subject IS NOT NULL AND revoked_at IS NULL`,
    // Two admins revoking at once: the second write fails, so the revoke is recorded once.
    `CREATE TRIGGER IF NOT EXISTS credentials_revoke_once BEFORE UPDATE OF revoked_at ON credentials WHEN OLD.revoked_at IS NOT NULL
     BEGIN SELECT RAISE(ABORT, '${REVOKED}'); END`,
    `ALTER TABLE events ADD COLUMN credential TEXT`,
    // Keys replace the single token, whose UNIQUE column SQLite can't drop; installations start fresh, so old tokens just stop.
    `CREATE TABLE service_accounts_next (id TEXT PRIMARY KEY, name TEXT NOT NULL, grants TEXT NOT NULL, disabled INTEGER NOT NULL DEFAULT 0)`,
    `INSERT INTO service_accounts_next (id, name, grants, disabled) SELECT id, name, grants, disabled FROM service_accounts`,
    `DROP TABLE service_accounts`,
    `ALTER TABLE service_accounts_next RENAME TO service_accounts`,
  ],
];

async function schemaVersion(db: SqlDatabase): Promise<number> {
  const [row] = await db.all("SELECT MAX(version) AS version FROM schema_version");
  return Number(row?.version ?? 0);
}

export async function migrate(db: SqlDatabase): Promise<void> {
  await db.batch([{ sql: "CREATE TABLE IF NOT EXISTS schema_version (version INTEGER NOT NULL)" }]);
  for (let version = await schemaVersion(db); version < MIGRATIONS.length; version++) {
    const statements = (MIGRATIONS[version] ?? []).map((sql) => ({ sql }));
    try {
      await db.batch([...statements, { sql: "INSERT INTO schema_version (version) VALUES (?)", params: [version + 1] }]);
    } catch (error) {
      // Two isolates can race. An ALTER can't run twice, so the loser fails after the winner's work is already done.
      const applied = await schemaVersion(db);
      if (applied <= version) throw error;
      version = applied - 1;
    }
  }
}
