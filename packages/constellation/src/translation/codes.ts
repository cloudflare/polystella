import * as z from "zod";

/**
 * One of `codes`, each with its meaning for the API's OpenAPI document. More can be added, so the document never closes the list
 * with an `enum`: a client generated from one would break on a new code.
 */
export const openCodes = <const Code extends string>(codes: readonly Code[], meanings: Record<Code, string>) =>
  z.enum(codes).meta({
    description: ["New codes may be added, so accept others. Known codes:", "", ...codes.map((c) => `- \`${c}\`: ${meanings[c]}`)].join(
      "\n",
    ),
    "x-extensible-enum": codes,
  });
