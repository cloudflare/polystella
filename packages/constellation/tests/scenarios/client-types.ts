// The part of the generated client that tests/scenarios/client.ts uses. The client exists only in a temporary folder, so
// tests/client-generation.test.ts proves that the generated one fits these. Keep this file free of imports.

export interface CallOptions {
  headers?: NonNullable<RequestInit["headers"]>;
  signal?: AbortSignal;
  onResponse?: (response: Response) => void;
}

export interface Answer {
  requestId: string;
  status: string;
  replayOf?: string;
  results: Record<string, { status: string; content?: unknown; errors: { code: string }[] }>;
}

export interface Bundle {
  release: number;
  source: string;
  locales: Record<string, { doNotTranslate: unknown[] }>;
}

export interface Client {
  getHealth(request?: Record<string, never>, options?: CallOptions): Promise<{ status: string }>;
  getReadiness(request?: Record<string, never>, options?: CallOptions): Promise<{ status: string }>;
  translate(
    request: { content: string | Record<string, unknown>; targetLocales: string[]; format?: "catalog" },
    options?: CallOptions,
  ): Promise<Answer>;
  getGlossaryBundle(request: { project: string; source: string }, options?: CallOptions): Promise<Bundle>;
  getGlossaryBundleRelease(request: { project: string; source: string; release: number }, options?: CallOptions): Promise<Bundle>;
}

export type CreateClient = (options: {
  baseUrl: string;
  token?: string;
  fetch?: typeof fetch;
  headers?: NonNullable<RequestInit["headers"]>;
}) => Client;
