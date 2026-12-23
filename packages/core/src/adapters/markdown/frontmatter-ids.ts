import { parsePath } from "../key-paths.js";

/** Keys that would read back as another key or an array item, or break the `@@<id>@@` marker line. */
const AMBIGUOUS_KEY_RE = /^\["|\[\d+\]$|[@\p{Cc}]|\s$/u;

/** `key` or `key[index]`, the part of a frontmatter segment id after `fm:`; an ambiguous key is quoted as in `parsePath`. */
export function formatFrontmatterPath(key: string, index?: number): string {
  const name = AMBIGUOUS_KEY_RE.test(key) ? `[${JSON.stringify(key).replaceAll("@", "\\u0040")}]` : key;
  return index === undefined ? name : `${name}[${index}]`;
}

export function parseFrontmatterPath(path: string): { key: string; index?: number | undefined } {
  if (path.startsWith('["')) {
    const [key, index] = parsePath(path).segments;
    return { key: String(key), index: typeof index === "number" ? index : undefined };
  }
  const item = /^(.+)\[(\d+)\]$/s.exec(path);
  return item?.[1] === undefined ? { key: path } : { key: item[1], index: Number(item[2]) };
}
