import { type Change, type Entity, type Scope, entityRef, entityScope, recordChange } from "../src/index.js";
import { sqlite } from "../src/node/index.js";
import { migrate } from "../src/server/index.js";
import { publishEntities, saveDraft } from "../src/server/store.js";
import { at, change, dnt, inflection, marker, project, randomFrom, rule, term } from "./fixtures.js";

export const ADMIN = "inger@example.com";
export const LOCALES = ["de-DE", "ja-JP", "fr-FR"];
/** A whole number, because an object lists those first. */
export const PROJECTS = ["blog", "docs", "2024"];
/** Entries left in its layers, but no project: an old database can hold that. */
export const DELETED = "gone";
export const RULE_IDS = ["tone", "length", "dates"];
const plain = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

/** A random database: published entries out of the order they were stored in, and drafts that add, edit, move and remove. */
export async function world(seed: number) {
  const random = randomFrom(seed * 7919);
  const pick = <T>(items: readonly T[]): T => items[random(items.length)] as T;
  let made = 0;
  const layer = (id = pick([...PROJECTS, "blog", "shared", "shared", DELETED])): Scope =>
    id === "shared" ? at("shared", pick(["global", ...LOCALES])) : at(id, pick(["global", ...LOCALES]), pick(["all", "default", "mobile"]));
  const newProject = (id: string): Entity => ({
    kind: "project",
    value: project(id, LOCALES, {
      useShared: { rules: random(4) > 0, dnt: random(4) > 0, terms: random(4) > 0 },
      sources: [
        { id: "default", name: "Default" },
        { id: "mobile", name: "Mobile", ...(random(3) === 0 ? { sourceLocale: "de-DE" } : {}) },
      ],
    }),
  });
  const localised = (scope: Scope): Scope => (scope.locale === "global" ? { ...scope, locale: pick(LOCALES) } : scope);
  const entry = (scope: Scope, id = `e${++made}`, kind = random(12)): Entity => {
    const text = pick(["Acme", "acme", "Cart"]);
    const flags = random(3) === 0 ? { ignoreCase: true } : {};
    if (kind < 5) return { kind: "rule", value: rule(id, pick(RULE_IDS), scope, pick(["Warm", "Brief", "Kind"])) };
    if (kind < 7) return { kind: "dnt", value: dnt(id, scope, text, flags) };
    if (kind < 9) return { kind: "term", value: term(id, localised(scope), text, pick(["eins", "zwei"]), flags) };
    if (kind === 9) return { kind: "readme", value: { scope, body: pick(["Hi", "Ho"]) } };
    if (kind === 10 && scope.project === "shared")
      return { kind: "inflection", value: inflection(pick(["en", "de"]), { suffixes: [["", pick(["en", "s"])]] }) };
    const list = pick(["rules", "dnt", "terms"] as const);
    const key = list === "rules" ? pick(RULE_IDS) : text;
    return { kind: "marker", value: marker(id, localised(scope), list, key, pick(["on", "off"] as const)) };
  };

  const start = [...PROJECTS.filter(() => random(5) > 0).map(newProject), ...Array.from({ length: 15 + random(50) }, () => entry(layer()))];
  const published = plain([...new Map(start.map((e) => [entityRef(e), e])).values()]);
  const byRef = new Map(published.map((e) => [entityRef(e), e]));
  // Publish numbers in a random order, so neither the refs nor the order of the rows says where an entry goes.
  const numbers = published.map((_, i) => i).sort(() => random(3) - 1);

  let drafts: Change[] = [];
  for (let i = random(25); i > 0; i--) {
    const roll = random(10);
    let after: Entity | null = null;
    let before: Entity | null = null;
    if (roll < 4 || published.length === 0) after = entry(layer());
    else if (roll < 5) before = pick(published);
    else if (roll < 9) {
      before = pick(published);
      if (before.kind === "project") after = newProject(before.value.id);
      else if ("id" in before.value) {
        const kind = { rule: 0, dnt: 5, term: 7, marker: 11, readme: 9, inflection: 10 }[before.kind];
        // An approval can leave a waiting draft that moves its entry to another layer.
        after = entry(random(4) > 0 ? before.value.scope : layer(), before.value.id, kind);
      }
    } else after = newProject(pick([...PROJECTS, "new"]));
    const subject = after ?? before;
    if (!subject) continue;
    const ref = entityRef(subject);
    // Few different times, so drafts often share one, as those of one save do.
    const time = `2026-12-${10 + random(3)}`;
    drafts = recordChange<Change>(drafts, {
      id: `c${++made}`,
      ref,
      scope: entityScope(subject),
      before: byRef.get(ref) ?? null,
      after,
      by: pick([ADMIN, "roberta@example.com"]),
      at: time,
    });
  }

  const db = sqlite();
  await migrate(db);
  const writes = [...published.flatMap((e, i) => publishEntities([change(null, e)], numbers[i] ?? i)), ...plain(drafts).map(saveDraft)];
  if (writes.length > 0) await db.batch(writes);
  return { db, random };
}
