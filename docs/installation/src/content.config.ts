import { apiCollection } from "@cloudflare/nimbus-docs/content";
import { defineCollection } from "astro:content";

export const collections = {
  api: defineCollection(apiCollection()),
};
