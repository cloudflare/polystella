import * as z from "zod";
import { PROBLEM_CODES, localeSchema, problemSchema } from "../translation/outcomes.js";

/** `cancelling` ends in one of the last four, like `running`. Whether a job's texts are still there is `contentExpired`, not a status. */
export const JOB_STATUSES = ["queued", "running", "cancelling", "success", "partial", "failed", "cancelled"] as const;
export type JobStatus = (typeof JOB_STATUSES)[number];

/** A locale is never `cancelling`: its job is. */
const LOCALE_STATUSES = ["queued", "running", "success", "partial", "failed", "cancelled"] as const;
export type JobLocaleStatus = (typeof LOCALE_STATUSES)[number];

/** Why a text or a locale of a job has no translation. */
export const JOB_PROBLEM_CODES = [...PROBLEM_CODES, "CANCELLED", "SAVED_WORK_UNREADABLE"] as const;

const jobProblemSchema = problemSchema.extend({ code: z.enum(JOB_PROBLEM_CODES) });
export type JobProblem = z.infer<typeof jobProblemSchema>;

/** The translation into one locale: what an immediate translation answers, with the codes that only jobs have. */
export const jobResultSchema = localeSchema.extend({ errors: z.array(jobProblemSchema) });
export type JobResult = z.infer<typeof jobResultSchema>;

const countsSchema = z
  .object({
    total: z.number(),
    completed: z.number().describe("succeeded and failed together. A text that was cancelled is never completed."),
    succeeded: z.number(),
    failed: z.number().describe("Texts that nothing will translate any more in this job."),
  })
  .describe("Texts, counted once for each target locale. No count ever goes down.");

const errorCountSchema = z
  .object({
    code: z.enum(JOB_PROBLEM_CODES),
    message: z.string().describe("What went wrong, in words. The wording can change."),
    count: z.number(),
  })
  .describe("One kind of problem and how often it happened. The result names the texts.");
export type JobErrorCount = z.infer<typeof errorCountSchema>;

const date = (what: string) => z.string().describe(`${what} In UTC, such as 2027-01-31T09:30:00.000Z.`);

/** A job in a list. */
export const jobSummarySchema = z.object({
  id: z.string(),
  status: z
    .enum(JOB_STATUSES)
    .describe(
      "partial: some texts couldn't be translated. failed: no locale can be used. cancelled: it was stopped before every text " +
        "was done, and what was finished can still be used.",
    ),
  owner: z.string().describe("Who submitted it: a person's email, or service-account: and an id."),
  project: z.string(),
  source: z.string().describe("The id of the content source."),
  targetLocales: z.array(z.string()),
  counts: countsSchema,
  createdAt: date("When the job was accepted."),
  deadlineAt: date("When unfinished work stops."),
  startedAt: date("When work began. Absent while it hasn't.").optional(),
  endedAt: date("Absent while the job isn't over.").optional(),
  contentExpired: z.boolean().describe("True once the job's texts, those sent and those translated, can't be read any more."),
  contentExpiresAt: date("When the texts expire, or did. Absent while the job isn't over.").optional(),
  metadataExpiresAt: date("When the job itself is forgotten, and its Idempotency-Key with it. Absent while the job isn't over.").optional(),
});
export type JobSummary = z.infer<typeof jobSummarySchema>;

export const jobSchema = jobSummarySchema.extend({
  locales: z
    .record(
      z.string(),
      z.object({
        status: z.enum(LOCALE_STATUSES),
        counts: countsSchema,
        errors: z.array(errorCountSchema).describe("Why texts have no translation. Empty until the locale is over."),
      }),
    )
    .describe("By target locale."),
});
/** What anyone who may see a job sees of it. It never holds a text, the name of one, or a glossary entry. */
export type Job = z.infer<typeof jobSchema>;
