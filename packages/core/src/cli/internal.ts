// Private to the CLI handlers: no barrel or package export re-exports this module.
export const DEFAULT_CATALOG_BASE = "./src/content/i18n";

export function isNotFound(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
