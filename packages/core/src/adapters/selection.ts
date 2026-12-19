import picomatch from "picomatch";

const patternMatcherCache = new Map<string, (path: string) => boolean>();

/** Key paths of every rule whose glob matches `sourcePath`, deduplicated in rule order. */
export function matchingKeyPaths(sourcePath: string, translatableKeys: Record<string, string[]>): string[] {
  const matched: string[] = [];
  for (const [pattern, paths] of Object.entries(translatableKeys)) {
    if (!getMatcher(pattern)(sourcePath)) continue;
    for (const path of paths) {
      if (!matched.includes(path)) matched.push(path);
    }
  }
  return matched;
}

function getMatcher(pattern: string): (path: string) => boolean {
  const cached = patternMatcherCache.get(pattern);
  if (cached !== undefined) return cached;
  const matcher = picomatch(pattern);
  patternMatcherCache.set(pattern, matcher);
  return matcher;
}
