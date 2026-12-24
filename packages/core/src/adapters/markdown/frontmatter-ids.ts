import { parsePath } from "../key-paths.js";

/** Paths that would read as a quoted key, or break the `@@<id>@@` marker line. */
const UNSAFE_PATH_RE = /^\["|[@\n]|\s$/;

/** `key` or `key[index]`, the part of a frontmatter segment id after `fm:`; a key that would not read back is quoted as in `parsePath`. */
export function formatFrontmatterPath(key: string, index?: number): string {
  const item = index === undefined ? "" : `[${index}]`;
  const path = key + item;
  if (!UNSAFE_PATH_RE.test(path)) {
    const read = parseFrontmatterPath(path);
    if (read.key === key && read.index === index) return path;
  }
  return `[${JSON.stringify(key).replaceAll("@", "\\u0040")}]${item}`;
}

export function parseFrontmatterPath(path: string): { key: string; index?: number | undefined } {
  if (path.startsWith('["')) {
    const [key, index] = parsePath(path).segments;
    return { key: String(key), index: typeof index === "number" ? index : undefined };
  }
  const item = /^([^[]+)\[(\d+)\]$/.exec(path);
  return item?.[1] === undefined ? { key: path } : { key: item[1], index: Number(item[2]) };
}
