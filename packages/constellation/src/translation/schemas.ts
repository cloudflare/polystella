import * as z from "zod";
import { usageSchema } from "./calls.js";
import { answerSchema, localeSchema, problemSchema } from "./outcomes.js";
import { translationRequestSchema } from "./request.js";

/** The JSON Schemas of what a translation request takes and answers, by their names in the API's OpenAPI document. */
export function translationSchemas(): Record<string, Record<string, unknown>> {
  const registry = z
    .registry<{ id: string }>()
    .add(translationRequestSchema, { id: "TranslationRequest" })
    .add(answerSchema, { id: "TranslationAnswer" })
    .add(localeSchema, { id: "LocaleTranslation" })
    .add(problemSchema, { id: "TranslationProblem" })
    .add(usageSchema, { id: "TranslationUsage" });
  // Input mode, because output mode closes every object, and readers of an answer must accept fields they don't know.
  const { schemas } = z.toJSONSchema(registry, { io: "input", uri: (id) => `#/components/schemas/${id}` });
  // An `$id` would make every `$ref` inside it resolve against it.
  return Object.fromEntries(Object.entries(schemas).map(([name, { $schema: _dialect, $id: _id, ...schema }]) => [name, schema]));
}
