import {
  type Alias,
  type Document,
  isAlias,
  isCollection,
  isMap,
  isPair,
  isScalar,
  isSeq,
  LineCounter,
  parse,
  parseDocument,
  type Scalar,
  type YAMLMap,
  YAMLParseError,
  type YAMLSeq,
} from "yaml";

/** Without the parser's warnings, which quote the file's own lines in the log. Errors still throw; `"silent"` would hide them. */
const QUIET = { logLevel: "error" } as const;

/** `yaml` refuses a file when the uses of one anchor, times the uses nested in it, pass this. */
const MAX_ALIAS_COUNT = 100;
/** Nodes that may be visited to count aliases, about 100 ns each. Only values that hold themselves can need more. */
const MAX_COUNTING_STEPS = 20_000_000;
/** Key comparisons, about 5 ns each, that `yaml` may spend on naming a file's first error. */
const MAX_KEY_COMPARISONS = 50_000_000;
/** `yaml` lists every anchor again, about 30 ns each, to write a key that is a list or a map as text. */
const MAX_ANCHORS_LISTED = 50_000_000;

/**
 * Reads YAML like `yaml`'s own `parse`, but in time that grows with the file: `parse` compares each key with every other
 * key of its map, and searches the file, or visits all of it, again for each alias. Unlike `parse`, it refuses keys such
 * as `1` and `"1"` in one map: as JavaScript properties they are one, so a value would go missing.
 */
export function parseYaml(source: string): unknown {
  const lineCounter = new LineCounter();
  const doc = parseDocument(source, { ...QUIET, uniqueKeys: false, lineCounter });
  const { duplicateKeyAt, sameNameAt, keyComparisons, anchorsListed, targets, empty } = inspect(doc);
  const [error] = doc.errors;
  if (duplicateKeyAt === undefined) {
    if (error !== undefined) throw error;
  } else {
    // Reading again with `yaml`'s own key check gives its own first error. What follows this document has unchecked keys, so
    // only enough of it stays for the line an error quotes.
    if (keyComparisons <= MAX_KEY_COMPARISONS) return parse(source.slice(0, doc.range[2] + 100), QUIET);
    if (error !== undefined && error.pos[0] < duplicateKeyAt) throw error;
    throw duplicateKey("Map keys must be unique", duplicateKeyAt, lineCounter);
  }
  if (anchorsListed > MAX_ANCHORS_LISTED) throw tooSlow("anchors beside keys that are lists or maps");
  resolveDirectly(targets, empty);
  const value: unknown = doc.toJS();
  if (sameNameAt !== undefined) throw duplicateKey("Two keys of a map have the same name once read", sameNameAt, lineCounter);
  return value;
}

function duplicateKey(problem: string, offset: number, lineCounter: LineCounter): YAMLParseError {
  const at = lineCounter.linePos(offset);
  const message = `${problem} at line ${at.line}, column ${at.col}`;
  return Object.assign(new YAMLParseError([offset, offset + 1], "DUPLICATE_KEY", message), { linePos: [at] });
}

/** The type `yaml` throws when it finds an alias used too much. */
const tooSlow = (what: string): ReferenceError =>
  new ReferenceError(`[polystella] this YAML has too many ${what} for its size. Write some of the repeated values out in full.`);

type Anchored = Scalar | YAMLMap | YAMLSeq;
type AnchorCounts = NonNullable<Parameters<Alias["resolve"]>[1]>["anchors"];

interface Inspection {
  /** Where the first repeated key starts. */
  duplicateKeyAt: number | undefined;
  /** Where the first key starts that differs from an earlier one but reads as the same property, such as `"1"` after `1`. */
  sameNameAt: number | undefined;
  keyComparisons: number;
  anchorsListed: number;
  /** The value each alias stands for. An alias with no anchor before it has none. */
  targets: Map<Alias, Anchored>;
  /** Values with nothing in them but empty lists and maps, or aliases to such, which count for nothing. */
  empty: Set<Anchored>;
}

function inspect(doc: Document.Parsed): Inspection {
  const found: Inspection = {
    duplicateKeyAt: undefined,
    sameNameAt: undefined,
    keyComparisons: 0,
    anchorsListed: 0,
    targets: new Map(),
    empty: new Set(),
  };
  const anchors = new Map<string, Anchored>();
  let otherKeys = 0;
  const read = (node: unknown): boolean => {
    if (isPair(node)) {
      const keyIsEmpty = read(node.key);
      return read(node.value) && keyIsEmpty;
    }
    if (isAlias(node)) {
      const target = anchors.get(node.source);
      if (target === undefined) return false;
      found.targets.set(node, target);
      return found.empty.has(target);
    }
    if ((isScalar(node) || isCollection(node)) && node.anchor !== undefined) anchors.set(node.anchor, node);
    if (!isCollection(node)) return false;
    const keys = new Set<unknown>();
    const names = new Set<string>();
    let isEmpty = true;
    for (const item of node.items) {
      if (isMap(node) && isPair(item)) {
        const key = isScalar(item.key) ? item.key.value : item.key;
        found.keyComparisons += keys.size;
        if (!isScalar(item.key)) otherKeys += 1;
        // NaN never equals itself, in `yaml` either.
        const start = (item.key as { range?: [number] } | null)?.range?.[0] ?? 0;
        if (keys.has(key) && !Number.isNaN(key)) found.duplicateKeyAt ??= start;
        keys.add(key);
        // shortcut: a key that is a list or a map isn't compared by name; do so if real files repeat one.
        const named = isAlias(item.key) ? anchors.get(item.key.source) : item.key;
        if (isScalar(named) && typeof named.value !== "symbol") {
          const name = String(named.value ?? "");
          if (names.has(name)) found.sameNameAt ??= start;
          names.add(name);
        }
      }
      if (!read(item)) isEmpty = false;
    }
    if (isEmpty && (isMap(node) || isSeq(node))) found.empty.add(node);
    return isEmpty;
  };
  read(doc.contents);
  found.anchorsListed = otherKeys * anchors.size;
  return found;
}

/** Hands each alias its value, and counts as `yaml` does, so the same files have too many aliases. */
function resolveDirectly(targets: ReadonlyMap<Alias, Anchored>, empty: ReadonlySet<Anchored>): void {
  let steps = 0;
  const countIn = (node: unknown, anchors: AnchorCounts): number => {
    if (++steps > MAX_COUNTING_STEPS) throw tooSlow("aliases");
    if (isAlias(node)) {
      const target = targets.get(node);
      const data = target && anchors.get(target);
      return data ? data.count * data.aliasCount : 0;
    }
    if (isPair(node)) return Math.max(countIn(node.key, anchors), countIn(node.value, anchors));
    if (!isCollection(node)) return 1;
    return node.items.reduce<number>((most, item) => Math.max(most, countIn(item, anchors)), 0);
  };
  for (const [alias, target] of targets) {
    const search = alias.resolve.bind(alias);
    alias.resolve = (doc, context) => {
      const data = context?.anchors.get(target);
      if (context === undefined || data === undefined) return search(doc, context);
      data.count += 1;
      if (data.aliasCount === 0 && !empty.has(target)) data.aliasCount = countIn(target, context.anchors);
      if (data.count * data.aliasCount > MAX_ALIAS_COUNT) {
        throw new ReferenceError("Excessive alias count indicates a resource exhaustion attack");
      }
      return target;
    };
  }
}
