// Web APIs only, without imports: the Node test and vitest.workerd.config.ts both generate a client from this.

/** A copy of openapi.json whose translate also lists 503, in the shapes of its 504: a refusal, or a failed answer. */
export function listing503(document: unknown): unknown {
  const copy = structuredClone(document) as { paths: Record<string, { post: { responses: Record<string, unknown> } }> };
  const translate = copy.paths["/api/v1/translate"]?.post;
  if (!translate?.responses["504"]) throw new Error("translate and its 504 are what 503 is copied from");
  translate.responses["503"] = translate.responses["504"];
  return copy;
}
