import { jsonAdapter } from "@cloudflare/polystella-core/adapters";
import { buildPrompt, EMPTY_GLOSSARY } from "@cloudflare/polystella-core";
import { buildTranslateFn } from "@cloudflare/polystella-core/catalog";
import { extractTokens } from "@cloudflare/polystella-core/catalog/translate";
import { createWorkersAIBindingTranslator } from "@cloudflare/polystella-core/providers";
import { access, d1, r2 } from "@cloudflare/polystella-constellation/cloudflare";
import { createConstellation } from "@cloudflare/polystella-constellation/server";
import { createClient } from "generated-constellation-client";

interface Env {
  DB: Parameters<typeof d1>[0];
  SNAPSHOTS: Parameters<typeof r2>[0];
}

export default {
  async fetch(_request: Request, env: Env): Promise<Response> {
    const prompt = buildPrompt({
      segments: [{ id: "title", text: "Hello" }],
      glossary: EMPTY_GLOSSARY,
      sourceLocale: "en-US",
      targetLocale: "pt-BR",
    });
    const source = '{"entry":{"title":"Hello"}}';
    const parsed = jsonAdapter.parse(source);
    const output = jsonAdapter.applyTranslations(parsed, source, new Map([["entry.title", "Ola"]]));
    const translator = createWorkersAIBindingTranslator({
      modelId: "@cf/test/model",
      maxTokens: 32,
      run: async () => "Ola",
    });

    const constellation = createConstellation({
      db: d1(env.DB),
      snapshots: r2(env.SNAPSHOTS),
      identity: access({ teamDomain: "example.cloudflareaccess.com", audience: "test" }),
      admins: [],
    });
    const signedOut = await constellation.fetch(new Request("https://example.test/api/overview"));
    // Built on request, by real workerd, which forbids building code from text.
    const openapi = await constellation.fetch(new Request("https://example.test/api/v1/openapi.json"));

    const client = createClient({
      baseUrl: "https://example.test",
      fetch: (input, init) => constellation.fetch(new Request(input, init)),
    });
    const refused = await client.translate({ content: "Hello", targetLocales: ["pt-BR"] }).then(
      () => 200,
      (error: { status: number }) => error.status,
    );

    return Response.json({
      prompt: prompt.userPrompt.includes("@@title@@"),
      catalog: buildTranslateFn({ greeting: "Ola, {{name}}" })("greeting", { name: "Diogo" }),
      tokens: [...extractTokens("Ola, {{name}}")],
      title: (JSON.parse(output) as { entry: { title: string } }).entry.title,
      translation: await translator.translate("system", "user"),
      constellation: signedOut.status,
      openapi: ((await openapi.json()) as { openapi: string }).openapi,
      client: { health: (await client.getHealth()).status, refused },
    });
  },
};
