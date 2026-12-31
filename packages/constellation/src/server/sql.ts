export type SqlValue = string | number | null;
export type SqlRow = Record<string, SqlValue>;

export interface SqlStatement {
  sql: string;
  params?: SqlValue[];
}

/** The database Constellation needs: SQLite dialect, `?` placeholders. */
export interface SqlDatabase {
  all(sql: string, params?: SqlValue[]): Promise<SqlRow[]>;
  /** Runs every statement or none, in order, and gives the rows of each: what a write with `RETURNING` changed. */
  batch(statements: SqlStatement[]): Promise<SqlRow[][]>;
  /** Bytes in use, without free space, as cheaply as the database can tell and with no query of its own to a remote one. Undefined while unknown. */
  usedBytes?(): number | undefined;
}

/** The error message the database raises when a request was already settled. */
export const SETTLED = "constellation: request already settled";
export const TOO_MANY_REQUESTS = "constellation: too many requests";
/** The error message the database raises when a credential was already revoked. */
export const REVOKED = "constellation: credential already revoked";

const layerOf = (json: string, scope: string): string =>
  ["project", "source", "locale"].map((part) => `json_extract(${json}, '${scope}.${part}')`).join(" || ':' || ");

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
    // Releases, pins and fetches belong to a content source; the token stays per project. Existing rows are the default source's.
    // Created first on purpose: an isolate that lost a race to another one fails here, before it rewrites any rows.
    `CREATE TABLE source_delivery (project TEXT NOT NULL, source TEXT NOT NULL, pin INTEGER, fetched_at TEXT, fetched_release INTEGER, highest_release INTEGER, PRIMARY KEY (project, source))`,
    `CREATE TABLE releases_by_source (project TEXT NOT NULL, source TEXT NOT NULL, number INTEGER NOT NULL, locales TEXT NOT NULL, note TEXT NOT NULL, by TEXT NOT NULL, at TEXT NOT NULL, snapshot TEXT NOT NULL, PRIMARY KEY (project, source, number))`,
    `INSERT INTO releases_by_source SELECT project, 'default', number, locales, note, by, at, snapshot FROM releases`,
    `DROP TABLE releases`,
    `ALTER TABLE releases_by_source RENAME TO releases`,
    `INSERT INTO source_delivery (project, source, pin, fetched_at, fetched_release, highest_release) SELECT project, 'default', pin, fetched_at, fetched_release, fetched_release FROM delivery WHERE pin IS NOT NULL OR fetched_at IS NOT NULL`,
    `CREATE TABLE delivery_tokens (project TEXT PRIMARY KEY, token_hash TEXT)`,
    `INSERT INTO delivery_tokens SELECT project, token_hash FROM delivery`,
    `DROP TABLE delivery`,
    `ALTER TABLE delivery_tokens RENAME TO delivery`,
  ],
  [
    // Service accounts replace project tokens, which were all the delivery table still held; builds need an account's token.
    // First on purpose: an isolate that lost a race to another one fails here.
    `DROP TABLE delivery`,
    // Machine callers, kept when disabled so history keeps their names. Only a token's SHA-256 is stored.
    `CREATE TABLE IF NOT EXISTS service_accounts (id TEXT PRIMARY KEY, name TEXT NOT NULL, grants TEXT NOT NULL, disabled INTEGER NOT NULL DEFAULT 0, token_hash TEXT UNIQUE)`,
    // State reads load every pending request, so one token can't fill them, even by withdrawing and resubmitting.
    // Settling (an upsert) isn't counted.
    `CREATE INDEX IF NOT EXISTS requests_by_account ON requests (by, status, at)`,
    `CREATE TRIGGER IF NOT EXISTS requests_service_account_cap BEFORE INSERT ON requests
     WHEN NEW.by LIKE 'service-account:%' AND NOT EXISTS (SELECT 1 FROM requests WHERE id = NEW.id)
       AND (SELECT COUNT(*) FROM requests WHERE by = NEW.by
            AND (status = 'pending' OR at > strftime('%Y-%m-%dT%H:%M:%fZ', NEW.at, '-1 hour'))) >= 20
     BEGIN SELECT RAISE(ABORT, '${TOO_MANY_REQUESTS}'); END`,
  ],
  [
    // Model settings apply at once, without drafts. revision is the model_setting_changes number that wrote the row.
    `CREATE TABLE IF NOT EXISTS model_settings (project TEXT NOT NULL, source TEXT NOT NULL, locale TEXT NOT NULL, settings TEXT NOT NULL, revision INTEGER NOT NULL, PRIMARY KEY (project, source, locale))`,
    // One row per settings change. Two changes from the same state take the same number, so only one writes; publish is
    // the publish the change was checked against, and NULL (failing the write) when another publish landed in between.
    `CREATE TABLE IF NOT EXISTS model_setting_changes (number INTEGER PRIMARY KEY, publish INTEGER NOT NULL)`,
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
  // Locales a release stopped serving; older releases have none recorded.
  [`ALTER TABLE releases ADD COLUMN dropped TEXT NOT NULL DEFAULT '[]'`],
  [
    // One price per model and source, so a source that goes away uncovers the next one's.
    `CREATE TABLE IF NOT EXISTS model_prices (model TEXT NOT NULL, source TEXT NOT NULL, price TEXT NOT NULL, updated_at TEXT NOT NULL, PRIMARY KEY (model, source))`,
    // asked is the sources and models a refresh reads. Whoever moves next_at on does the refresh, whatever other copies do.
    `CREATE TABLE IF NOT EXISTS model_price_refreshes (asked TEXT PRIMARY KEY, started_at TEXT NOT NULL, next_at TEXT NOT NULL)`,
  ],
  [
    // One row per Idempotency-Key in use, named by a hash of its account, operation and key. answer is NULL while request_id runs
    // and '' when it wasn't kept. Only request_id may fill or delete it. expires_at ends the lock, then the answer. bytes is the
    // answer's size, in the index because every save adds them up.
    `CREATE TABLE IF NOT EXISTS translation_replays (id TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, request_id TEXT NOT NULL, project TEXT NOT NULL, source TEXT NOT NULL, answer TEXT, bytes INTEGER NOT NULL DEFAULT 0, expires_at TEXT NOT NULL)`,
    `CREATE INDEX IF NOT EXISTS translation_replays_expiry ON translation_replays (expires_at, bytes)`,
  ],
  // What lists need of a request's changes, so they never read them. NULL for older requests: a rewrite could pass D1's limits.
  [`ALTER TABLE requests ADD COLUMN summary TEXT`],
  [
    // A new random value each time a draft is stored, whatever stores it: during an update, copies on the old code still write.
    // Id and time can stay the same: an approval rewrites waiting drafts, and two saves can share a millisecond.
    `ALTER TABLE drafts ADD COLUMN version TEXT NOT NULL DEFAULT ''`,
    `CREATE TRIGGER IF NOT EXISTS drafts_version_new AFTER INSERT ON drafts
     BEGIN UPDATE drafts SET version = lower(hex(randomblob(8))) WHERE ref = NEW.ref; END`,
    `CREATE TRIGGER IF NOT EXISTS drafts_version_changed AFTER UPDATE ON drafts WHEN NEW.version = OLD.version
     BEGIN UPDATE drafts SET version = lower(hex(randomblob(8))) WHERE ref = NEW.ref; END`,
  ],
  [
    // The `scopeKey` of each row's layer, worked out from its JSON, so nothing has to write it. Indexed with ref, whose start is the
    // entry's kind: a layer's on and off markers are found without reading its other entries.
    `ALTER TABLE entities ADD COLUMN layer TEXT GENERATED ALWAYS AS (CASE json_extract(entity, '$.kind')
       WHEN 'project' THEN json_extract(entity, '$.value.id') || ':all:global' ELSE ${layerOf("entity", "$.value.scope")} END) VIRTUAL`,
    `CREATE INDEX entities_layer ON entities (layer, ref)`,
    `ALTER TABLE drafts ADD COLUMN layer TEXT GENERATED ALWAYS AS (${layerOf("scope", "$")}) VIRTUAL`,
    `CREATE INDEX drafts_layer ON drafts (layer, ref)`,
  ],
  [
    // Background translation jobs. Their texts are files in jobs/{id}/. key_hash and request_hash are what is stored of an
    // Idempotency-Key, and fingerprint names the texts the job was split into. Expiry dates come when a job ends.
    // content_deleted is 1 from when the deletion of its texts begins, and 2 once they are gone.
    `CREATE TABLE IF NOT EXISTS jobs (id TEXT PRIMARY KEY, owner TEXT NOT NULL, credential TEXT, key_hash TEXT UNIQUE, request_hash TEXT, project TEXT NOT NULL, source TEXT NOT NULL, target_locales TEXT NOT NULL, status TEXT NOT NULL, segments INTEGER NOT NULL, fingerprint TEXT NOT NULL, succeeded INTEGER NOT NULL DEFAULT 0, failed INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, deadline_at TEXT NOT NULL, started_at TEXT, ended_at TEXT, content_ms INTEGER NOT NULL, metadata_ms INTEGER NOT NULL, content_expires_at TEXT, content_deleted INTEGER NOT NULL DEFAULT 0, metadata_expires_at TEXT) WITHOUT ROWID`,
    // One for each set of filters that listJobs takes, so that no list reads a job it leaves out.
    ...["", "owner"].flatMap((owner) =>
      ["", "project", "project, source"].flatMap((place) =>
        ["", "status"].map((status) => {
          const columns = [owner, place, status, "created_at"].filter((name) => name !== "").join(", ");
          return `CREATE INDEX IF NOT EXISTS jobs_by_${columns.replaceAll(", ", "_")} ON jobs (${columns})`;
        }),
      ),
    ),
    `CREATE INDEX IF NOT EXISTS jobs_content ON jobs (content_expires_at) WHERE content_deleted < 2`,
    `CREATE INDEX IF NOT EXISTS jobs_metadata ON jobs (metadata_expires_at) WHERE content_deleted = 2`,
    // epoch counts how often the locale was claimed. Only the last claim may write, and only until held_until. progress lists
    // the names of its saved files, in order, and result is the name of the last one.
    `CREATE TABLE IF NOT EXISTS job_locales (job_id TEXT NOT NULL, locale TEXT NOT NULL, status TEXT NOT NULL, epoch INTEGER NOT NULL DEFAULT 0, held_until TEXT NOT NULL, succeeded INTEGER NOT NULL DEFAULT 0, failed INTEGER NOT NULL DEFAULT 0, errors TEXT NOT NULL DEFAULT '[]', progress TEXT NOT NULL DEFAULT '[]', result TEXT, ended_at TEXT, PRIMARY KEY (job_id, locale)) WITHOUT ROWID`,
    `CREATE INDEX IF NOT EXISTS job_locales_open ON job_locales (held_until) WHERE ended_at IS NULL`,
    // A job's counts are always the sum of its locales', so that a list reads no locales.
    `CREATE TRIGGER IF NOT EXISTS job_counts AFTER UPDATE OF succeeded, failed ON job_locales
     BEGIN UPDATE jobs SET succeeded = succeeded + NEW.succeeded - OLD.succeeded, failed = failed + NEW.failed - OLD.failed WHERE id = NEW.job_id; END`,
    // A job's input is stored before the job is. Until then this row lets sweepJobs find a file that nobody finished.
    `CREATE TABLE IF NOT EXISTS job_uploads (job_id TEXT PRIMARY KEY, expires_at TEXT NOT NULL)`,
    `CREATE INDEX IF NOT EXISTS job_uploads_expiry ON job_uploads (expires_at)`,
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
