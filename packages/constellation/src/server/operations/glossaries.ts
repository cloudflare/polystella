import type { GLOSSARY_ENTRY_FLAGS, GlossaryInflectionRules } from "@cloudflare/polystella-core";
import * as z from "zod";
import type { BundleStyleRule, GlossaryBundle, LocaleGlossary } from "../../releases.js";
import { ID } from "../parse.js";
import { defineOperation, errorAnswer } from "./operation.js";

type Fields<Name extends PropertyKey> = Record<Name, z.ZodType>;

const flags = {
  ignoreCase: z.boolean().optional().describe("Match the term in any capitalisation. Default false."),
  inflections: z.boolean().optional().describe("Match the term's other forms too. Default false."),
  warnOnly: z.boolean().optional().describe("A missed entry only warns. Default: the value of inflections."),
} satisfies Fields<(typeof GLOSSARY_ENTRY_FLAGS)[number]>;

const styleRule = {
  category: z.string(),
  instruction: z.string(),
  when: z
    .union([z.object({ terms: z.array(z.string()) }), z.object({ pattern: z.string().describe("A JavaScript regular expression.") })])
    .optional()
    .describe("Absent when the rule is always sent. Otherwise it is sent only with texts that contain one of terms, or match pattern."),
} satisfies Fields<keyof BundleStyleRule>;

const localeGlossary = {
  version: z.string().describe("Changes when this locale's glossary does."),
  doNotTranslate: z
    .array(z.union([z.string(), z.object({ term: z.string(), ...flags })]))
    .describe("Terms to keep as they are. A plain string has the default settings."),
  preferredTranslations: z
    .record(z.string(), z.union([z.string(), z.object({ translation: z.union([z.string(), z.array(z.string()).min(1)]), ...flags })]))
    .describe("By source term. A list holds several equally approved translations."),
  styleRules: z.array(z.object(styleRule)),
} satisfies Fields<keyof LocaleGlossary | "version">;

const inflectionRules = {
  suffixes: z
    .array(z.tuple([z.string(), z.string()]))
    .optional()
    .describe("Pairs of a word ending and its replacement."),
  words: z.array(z.array(z.string())).optional().describe("Groups of forms of one word."),
} satisfies Fields<keyof GlossaryInflectionRules[string]>;

const bundle = {
  project: z.string(),
  source: z.string().describe("The content source."),
  release: z.int().describe("Counts the releases of this content source."),
  locales: z
    .record(z.string(), z.object(localeGlossary).meta({ id: "LocaleGlossary" }))
    .describe("Every locale of the content source, by locale tag."),
  inflectionRules: z
    .record(z.string(), z.object(inflectionRules))
    .optional()
    .describe("By language. Left out when there are none. A list that a language doesn't set keeps PolyStella's built-in one."),
} satisfies Fields<keyof GlossaryBundle>;

/** A made-up content source's bundle. */
const EXAMPLE_BUNDLE = {
  project: "example-project",
  source: "default",
  release: 3,
  locales: {
    "pt-PT": {
      version: "2",
      doNotTranslate: ["Acme"],
      preferredTranslations: { changes: "alterações" },
      styleRules: [{ category: "tone", instruction: "Address the reader formally." }],
    },
  },
} satisfies GlossaryBundle;

const description =
  "Needs glossary:read on the content source. An account without it gets the same 404 as for a source that doesn't exist.";

const paramDocs = { project: { description: "The project's id." }, source: { description: "The content source's id." } };

const answers = {
  200: {
    description: "The glossaries of every locale of the content source.",
    schema: z.object(bundle).meta({ id: "GlossaryBundle" }),
    example: EXAMPLE_BUNDLE,
  },
  401: errorAnswer("No valid service account key or machine identity."),
  404: errorAnswer("No such glossary for this account, or no such release."),
  410: errorAnswer("The content source was deleted. Only accounts that could read it get this."),
  500: errorAnswer("Something went wrong."),
};

export const glossaryOperations = [
  // First, because the log names both paths after the first one that fits.
  defineOperation({
    id: "getGlossaryBundle",
    method: "GET",
    path: "/glossaries/{project}/{source}.json",
    params: { project: ID, source: ID },
    paramDocs,
    summary: "Get the pinned or latest release of a glossary",
    description,
    audience: "public",
    signIn: "serviceAccount",
    answers,
    handle: ({ caller, context, params }, { bundle }) => bundle(caller, context, params.project, params.source),
  }),
  defineOperation({
    id: "getGlossaryBundleRelease",
    method: "GET",
    path: "/glossaries/{project}/{source}@{release}.json",
    params: { project: ID, source: ID, release: /^\d+$/ },
    paramDocs: { ...paramDocs, release: { schema: z.int().min(1) } },
    summary: "Get an exact release of a glossary",
    description,
    audience: "public",
    signIn: "serviceAccount",
    answers,
    handle: ({ caller, context, params }, { bundle }) => bundle(caller, context, params.project, params.source, params.release),
  }),
];
