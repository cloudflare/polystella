// Core loads both config files (with Astro's Vite fallback); `resolveOptions` validates them.
import { loadAstroConfig, loadPolystellaConfig } from "@cloudflare/polystella-core/cli/config";

import type { AstroI18nLike } from "../config/options.js";

export async function loadAstroI18n(cwd: string): Promise<AstroI18nLike | undefined> {
  const exported = await loadAstroConfig(cwd);
  if (typeof exported !== "object" || exported === null) {
    return undefined;
  }
  const i18n = (exported as { i18n?: unknown }).i18n;
  if (typeof i18n !== "object" || i18n === null) {
    return undefined;
  }
  return i18n as AstroI18nLike;
}

export { loadPolystellaConfig };
