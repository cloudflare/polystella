export interface SignedInUser {
  email: string;
  name?: string | undefined;
}

/** Reads who sent the request, or null when nobody is signed in. Roles live in the database, not here. */
export type Identity = (request: Request) => Promise<SignedInUser | null>;

/** Where release bundles live. Keys are never overwritten once a release points at them. */
export interface SnapshotStore {
  put(key: string, body: string): Promise<void>;
  get(key: string): Promise<string | null>;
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
