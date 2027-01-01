export interface SignedInUser {
  email: string;
  name?: string | undefined;
}

/** A machine the deployment verified, such as an Access service token. Admins link `machine` to a service account. */
export interface MachineIdentity {
  machine: string;
}

/**
 * Reads who sent the request, or null when nobody is signed in. Roles live in the database, not here. Return a machine only
 * for one you verified: Constellation lets it act as the service account an admin linked it to.
 */
export type Identity = (request: Request) => Promise<SignedInUser | MachineIdentity | null>;

/** Where release bundles live. Keys are never overwritten once a release points at them. */
export interface SnapshotStore {
  put(key: string, body: string): Promise<void>;
  get(key: string): Promise<string | null>;
}

/** A store that can also delete. Background jobs keep their texts in one, for a limited time. */
export interface JobFiles extends SnapshotStore {
  /** Deletes every file whose key starts with `folder` and a slash. There may be none. */
  deleteFolder(folder: string): Promise<void>;
}

/** Trusts a header set by a sign-in proxy in front of the app. Only safe when nothing can reach the app around the proxy. */
export const trustedHeader =
  (header: string): Identity =>
  async (request) => {
    const email = request.headers.get(header)?.trim();
    return email ? { email } : null;
  };

/** Everyone is the same user. For local development only. */
export const devIdentity =
  (user: SignedInUser): Identity =>
  async () =>
    user;

export function memorySnapshots(): SnapshotStore & { entries: Map<string, string> } {
  const entries = new Map<string, string>();
  return {
    entries,
    async put(key, body) {
      entries.set(key, body);
    },
    async get(key) {
      return entries.get(key) ?? null;
    },
  };
}
