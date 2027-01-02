import { TRANSLATION_FAILURE_CODES, type TranslationOutcome } from "@cloudflare/polystella-core";
import * as z from "zod";
import { CONTENT_FORMATS, MESSAGE_SYNTAXES } from "../model.js";
import type { ResolvedModelSettings } from "../models.js";
import type { JobFiles } from "../server/ports.js";
import { sha256 } from "../sha256.js";
import type { SourceText } from "../translation/content.js";
import { translationRequestSchema } from "../translation/request.js";
import { jobResultSchema } from "./contract.js";

// A job's texts, one folder for each job. Raise a file's version whenever its shape changes, also when the change is in Core's
// outcomes or in the state a worker keeps: a copy of the app from before or after an update must not misread it.

const modelSettingsSchema = z.object({
  chain: z.array(z.string()),
  maxTokens: z.number().exactOptional(),
  temperature: z.number().exactOptional(),
  timeoutMs: z.number().exactOptional(),
  firstTokenTimeoutMs: z.number().exactOptional(),
  idleTimeoutMs: z.number().exactOptional(),
}) satisfies z.ZodType<ResolvedModelSettings>;

/**
 * What a job runs with, fixed when it is accepted. `request` holds what the caller chose, and only that: a setting that is in
 * `settings` alone came from the installation at that moment. Parsing drops every other field, so no credential gets in.
 */
export const jobInputSchema = z.object({
  version: z.literal(1),
  /** Random, for `segmentsFingerprint`. Only here, never in the database. */
  salt: z.string(),
  request: translationRequestSchema,
  settings: z.object({
    project: z.string(),
    source: z.string(),
    sourceLocale: z.string(),
    format: z.enum(CONTENT_FORMATS),
    fields: z.array(z.string()),
    messageSyntax: z.enum(MESSAGE_SYNTAXES),
    /** The published release whose glossary it uses; null when there was none. */
    release: z.number().nullable(),
    /** By target locale. */
    models: z.record(z.string(), modelSettingsSchema),
  }),
});
export type JobInput = Omit<z.infer<typeof jobInputSchema>, "version" | "salt">;

const notes = {
  attempts: z.number(),
  warnings: z.array(z.string()).optional(),
  findings: z
    .array(z.object({ id: z.string(), severity: z.enum(["advisory", "blocking"]), message: z.string(), rule: z.string().optional() }))
    .optional(),
};
const outcomeSchema = z.discriminatedUnion("status", [
  z.object({ status: z.literal("translated"), translation: z.string(), modelId: z.string(), ...notes }),
  z.object({
    status: z.literal("failed"),
    codes: z.array(z.enum(TRANSLATION_FAILURE_CODES)),
    reasons: z.array(z.string()),
    providerError: z
      .object({
        kind: z.enum(["busy", "down", "refused"]),
        status: z.number().optional(),
        code: z.string().optional(),
        retryAfterMs: z.number().optional(),
      })
      .optional(),
    modelId: z.string().optional(),
    ...notes,
  }),
]) satisfies z.ZodType<TranslationOutcome>;

export const progressSchema = z.object({
  version: z.literal(1),
  outcomes: z.array(z.tuple([z.string(), outcomeSchema])),
  /** What the worker needs beside the outcomes to go on, such as attempts and usage. The last file's is the current one. */
  state: z.unknown().optional(),
});

export const resultFileSchema = z.object({ version: z.literal(1), result: jobResultSchema });

/** Why a job's file can't be used: `version` is one this app doesn't know, older or newer. `segments` means other texts than now. */
export class UnreadableJobFile extends Error {
  constructor(
    readonly reason: "missing" | "damaged" | "version" | "segments",
    path: string,
  ) {
    super(`Can't use ${path}: ${reason}`);
    this.name = "UnreadableJobFile";
  }
}

export const jobFolder = (id: string): string => `jobs/${id}`;
export const inputPath = (id: string): string => `${jobFolder(id)}/input.json`;
/** `name` is a hash of what is in the file, so a file that a row names never changes. */
export const localePath = (id: string, locale: string, name: string): string => `${jobFolder(id)}/${locale}/${name}.json`;

/**
 * Names the texts that content was split into. It changes when an update of the app splits the same content another way. `salt` is
 * that of the job's input: without it, someone who can only read the database could check a guess of a short text.
 */
export const segmentsFingerprint = (texts: readonly Pick<SourceText, "id" | "text">[], salt: string): Promise<string> =>
  sha256(JSON.stringify([salt, texts.map(({ id, text }) => [id, text])]));

const versioned = z.object({ version: z.number() });

export async function readJobFile<T extends z.ZodObject<{ version: z.ZodLiteral<number> }>>(
  files: Pick<JobFiles, "get">,
  path: string,
  schema: T,
): Promise<z.infer<T>> {
  const body = await files.get(path);
  if (body === null) throw new UnreadableJobFile("missing", path);
  let saved: unknown;
  try {
    saved = JSON.parse(body);
  } catch {
    throw new UnreadableJobFile("damaged", path);
  }
  const version = versioned.safeParse(saved, { jitless: true }).data?.version;
  if (version !== undefined && version !== schema.shape.version.value) throw new UnreadableJobFile("version", path);
  const parsed = schema.safeParse(saved, { jitless: true });
  if (!parsed.success) throw new UnreadableJobFile("damaged", path);
  return parsed.data;
}
