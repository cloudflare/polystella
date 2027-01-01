/** How long background jobs run and are kept, in milliseconds. */
export interface JobLimits {
  /** From acceptance to the deadline, with all waiting and recovery. */
  lifetimeMs: number;
  /** How long a job's texts are kept after it ended, when its request doesn't say. */
  contentMs: number;
  /** The longest a request may ask for. */
  maxContentMs: number;
  /** How long the job itself and its `Idempotency-Key` are kept after it ended, and never shorter than its texts. At least 1 hour. */
  metadataMs: number;
}

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
/** 100 years. The database can't write a date after the year 9999, and a job without an expiry date would never be deleted. */
const MOST_MS = 100 * 365 * DAY_MS;

export const DEFAULT_JOB_LIMITS: Readonly<JobLimits> = {
  lifetimeMs: DAY_MS,
  contentMs: 7 * DAY_MS,
  maxContentMs: 30 * DAY_MS,
  metadataMs: 30 * DAY_MS,
};

/** The deployment's limits, with the defaults for those it leaves out. Throws on a bad one, so it stops the app at startup. */
export function jobLimits(own: Partial<JobLimits> = {}): JobLimits {
  const limits = { ...DEFAULT_JOB_LIMITS };
  for (const [name, value] of Object.entries(own) as [string, unknown][]) {
    const key = (Object.keys(limits) as (keyof JobLimits)[]).find((k) => k === name);
    if (!key) throw new Error(`[constellation] jobLimits: ${name} is not a limit`);
    if (value === undefined) continue;
    const least = key === "metadataMs" ? HOUR_MS : 1;
    if (typeof value !== "number" || !Number.isInteger(value) || value < least || value > MOST_MS)
      throw new Error(`[constellation] jobLimits: ${key} must be a whole number from ${least} to ${MOST_MS}`);
    limits[key] = value;
  }
  if (limits.contentMs > limits.maxContentMs) throw new Error("[constellation] jobLimits: contentMs can't be more than maxContentMs");
  return limits;
}
