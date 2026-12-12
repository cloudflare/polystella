import {
  POLYSTELLA_API_BASE,
  type BatchCheckResponse,
  type BatchJobResultsResponse,
  type BatchJobsResponse,
  type BatchJobView,
  type CatalogExportResponse,
  type CatalogViewResponse,
  type CollectionPolicyResponse,
  type TranslateEntryResponse,
  type TranslationSandboxResponse,
} from "./contracts.js";
import type {
  BatchCheckInput,
  BatchResultsInput,
  BatchRetryInput,
  BatchStartInput,
  CatalogInput,
  SandboxInput,
  TranslateEntryInput,
} from "./operations.js";

export interface PolystellaClientOptions {
  /** The site's origin, such as https://example.com. */
  baseUrl: string;
  /** An EmDash personal access token (`ec_pat_…`) with the `admin` scope, of a user with the role the operation needs. */
  token: string;
  /** Defaults to the global `fetch`. */
  fetch?: typeof fetch | undefined;
}

/** Per-call options, such as `{ signal: AbortSignal.timeout(30_000) }`. */
export interface PolystellaCallOptions {
  signal?: AbortSignal | undefined;
}

/** A refused or failed call. `code` is EmDash's error code, such as `CONFLICT` or `FORBIDDEN`. */
export class PolystellaApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code: string | undefined,
  ) {
    super(message);
    this.name = "PolystellaApiError";
  }
}

/** Calls PolyStella's REST routes on an EmDash site. Standard `fetch` only, so it runs in Workers, CI and Node. */
export function createPolystellaClient({ baseUrl, token, fetch: fetchImpl = fetch }: PolystellaClientOptions) {
  async function call<T>(route: string, body: unknown, { signal }: PolystellaCallOptions = {}): Promise<T> {
    const response = await fetchImpl(new URL(`${POLYSTELLA_API_BASE}/${route}`, baseUrl), {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify(body),
      ...(signal === undefined ? {} : { signal }),
    });
    const payload: unknown = await response.json().catch(() => undefined);
    if (isEnvelope(payload) && payload.success) return payload.data as T;
    const error = isEnvelope(payload) && !payload.success ? payload.error : undefined;
    throw new PolystellaApiError(error?.message ?? `${route} failed with HTTP ${response.status}`, response.status, error?.code);
  }

  return {
    listBatchJobs: (options?: PolystellaCallOptions) => call<BatchJobsResponse>("batch/jobs", {}, options),
    listBatchResults: (input: BatchResultsInput, options?: PolystellaCallOptions) =>
      call<BatchJobResultsResponse>("batch/results", input, options),
    startBatchJob: (input: BatchStartInput, options?: PolystellaCallOptions) => call<BatchJobView>("batch/start", input, options),
    checkBatchEntries: (input: BatchCheckInput, options?: PolystellaCallOptions) => call<BatchCheckResponse>("batch/check", input, options),
    cancelBatchJob: (jobId: string, options?: PolystellaCallOptions) => call<BatchJobView>("batch/cancel", { jobId }, options),
    retryBatchJob: (input: BatchRetryInput, options?: PolystellaCallOptions) => call<BatchJobView>("batch/retry", input, options),
    getCatalog: (input: CatalogInput = {}, options?: PolystellaCallOptions) => call<CatalogViewResponse>("catalog", input, options),
    exportCatalog: (locale: string, options?: PolystellaCallOptions) => call<CatalogExportResponse>("catalog/export", { locale }, options),
    getCollectionPolicy: (collection: string, options?: PolystellaCallOptions) =>
      call<CollectionPolicyResponse>("policy", { collection }, options),
    translateText: (input: SandboxInput, options?: PolystellaCallOptions) =>
      call<TranslationSandboxResponse>("translation-sandbox", input, options),
    translateEntry: (input: TranslateEntryInput, options?: PolystellaCallOptions) =>
      call<TranslateEntryResponse>("translate-entry", input, options),
  };
}

export type PolystellaClient = ReturnType<typeof createPolystellaClient>;

type Envelope = { success: true; data: unknown } | { success: false; error?: { code?: string; message?: string } | undefined };

function isEnvelope(value: unknown): value is Envelope {
  return typeof value === "object" && value !== null && "success" in value && typeof value.success === "boolean";
}
