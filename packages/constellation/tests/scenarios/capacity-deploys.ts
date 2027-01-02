import { expect, it } from "vitest";

import type { Call, CallKind, CapacityAnswer, CapacityLimits, Permit, PoolLimits } from "../../src/capacity/capacity.js";
import { randomFrom } from "../fixtures.js";
import type { StartCapacity } from "./capacity.js";

const MINUTE = 60_000;
const PERMIT_MS = 165_000;
const MODELS = ["m1", "m2", "m3", "m4"];

// The other random tests count only what is in a pool now. This one also counts a model where it was last, by pools it knows as "p" and
// "q" whatever their names are after a deploy.
const P = { callsAtOnce: 4, requestsPerMinute: 8, tokensPerMinute: 800 };
const Q = { callsAtOnce: 5, requestsPerMinute: 12, tokensPerMinute: 900 };
type Setting = { slots?: number; slot?: number; pools?: Record<string, PoolLimits & { requestPerMinute?: number }> };
const GOOD: Setting = { pools: { p: { models: MODELS, ...P } } };
const SETTINGS: Setting[] = [
  GOOD,
  { pools: { p: { models: ["m1", "m2"], ...P }, q: { models: ["m3", "m4"], ...Q } } },
  { pools: { p: { models: ["m1"], ...P }, q: { models: ["m3"], ...Q } } },
  { pools: { p: { models: ["m1", "m3"], ...P }, q: { models: ["m2", "m3", "m4"], ...Q } } },
  { pools: { p: { models: ["m1", "m2", "m3"], requestPerMinute: 8 }, q: { models: ["m4"], ...Q } } },
  { pools: { p: { models: ["m1", "m4"], ...P }, q: { models: ["m2"], ...Q } } },
  { pools: { q: { models: ["m4"], ...Q } } },
  { slots: 6, pools: { p: { models: ["m3", "m4"], ...P }, q: { models: ["m1"], ...Q } } },
  { pools: {} },
  { slot: 3, pools: { p: { models: MODELS, ...P } } },
  { pools: undefined } as unknown as Setting,
];

/** Another reading of the rules, without `checkLimits`. */
const poolsOf = (setting: Setting, model: string): string[] =>
  Object.entries(setting.pools ?? {}).flatMap(([name, { models = [name] }]) => (models.includes(model) ? name : []));
const hasPools = (setting: Setting) => Object.keys(setting.pools ?? {}).length > 0;
const isStopped = (setting: Setting, model: string): boolean => {
  if (setting.slot !== undefined || ("pools" in setting && setting.pools === undefined)) return true;
  if (!hasPools(setting)) return false;
  const [pool, other] = poolsOf(setting, model);
  return pool === undefined || other !== undefined || setting.pools?.[pool]?.requestPerMinute !== undefined;
};

export function defineCapacityDeploys(start: StartCapacity, where: string, seeds: number): void {
  const name = `shared capacity ${where}, while pools are split, merged and renamed, passes no limit and leaves nobody waiting`;
  it(name, { timeout: 600_000 }, async () => {
    const seen: Record<string, number> = {};
    const note = (what: string) => void (seen[what] = (seen[what] ?? 0) + 1);
    for (let seed = 1; seed <= seeds; seed += 1) {
      const random = randomFrom(seed);
      const pick = <T>(list: readonly T[]): T => list[random(list.length)] as T;
      let setting: Setting = pick(SETTINGS);
      const names: Record<string, string> = { p: "p", q: "q" };
      const named = (own: Setting): Partial<CapacityLimits> => {
        const pools = Object.entries(own.pools ?? {}).map(([pool, limits]) => [names[pool] ?? pool, limits]);
        return (own.pools ? { ...own, pools: Object.fromEntries(pools) } : own) as Partial<CapacityLimits>;
      };
      const world = await start(named(setting));
      const running = new Map<string, { permit: Permit; kind: CallKind; tokens: number }>();
      const gone: Permit[] = [];
      let calls: { model: string; kind: CallKind; at: number; tokens: number; requests: number }[] = [];
      const waits = new Map<string, number>();
      const lastPool = new Map<string, string>();
      const asked = new Map<string, Partial<Call>>();
      let later: (() => void)[] = [];
      let pending = new Set<number>();
      let waiterId = 0;
      let nameId = 0;
      let event = 0;

      const poolFor = (model: string): string => {
        if (!hasPools(setting)) return model;
        return lastPool.get(model) ?? model;
      };
      const onlyPoolOf = (model: string): string | undefined => {
        const [pool, other] = poolsOf(setting, model);
        return other === undefined ? pool : undefined;
      };
      /** A model's last pool is that of the last deploy that put it in exactly one. */
      const remember = () => {
        for (const model of MODELS) lastPool.set(model, onlyPoolOf(model) ?? lastPool.get(model) ?? model);
      };
      remember();

      const check = (model: string, kind: CallKind, what: string) => {
        const where = `seed ${seed}, event ${event}, ${what} of ${model}, ${JSON.stringify(setting)}`;
        const now = Date.now();
        expect(isStopped(setting, model), `${where}: a call to a stopped model`).toBe(false);
        for (const [id, { permit }] of running) if (permit.expiresAt <= now) running.delete(id);
        const slots = setting.slots ?? 8;
        const pool = poolFor(model);
        const members = MODELS.filter((other) => poolFor(other) === pool);
        const limits: PoolLimits = hasPools(setting) ? (setting.pools?.[pool] ?? {}) : {};
        const out = [...running.values()];
        const inPool = out.filter(({ permit }) => members.includes(permit.model));
        const recent = calls.filter((call) => members.includes(call.model) && call.at > now - MINUTE);
        const hold = (name: string, limit: number | undefined, all: number, own: number) => {
          if (limit === undefined) return;
          expect(all, `${where}: ${name}`).toBeLessThanOrEqual(limit);
          if (kind === "background")
            expect(own, `${where}: background ${name}`).toBeLessThanOrEqual(limit - Math.ceil((limit * 2) / slots));
        };
        const bg = recent.filter((call) => call.kind === "background");
        const sum = (list: typeof calls, key: "tokens" | "requests") => list.reduce((total, call) => total + call[key], 0);
        hold("slots", slots, out.length, out.filter((one) => one.kind === "background").length);
        hold("calls at once", limits.callsAtOnce, inPool.length, inPool.filter((one) => one.kind === "background").length);
        hold("requests", limits.requestsPerMinute, sum(recent, "requests"), sum(bg, "requests"));
        hold("tokens", limits.tokensPerMinute, sum(recent, "tokens"), sum(bg, "tokens"));
        for (const member of members) expect(waits.get(member) ?? 0, `${where}: provider wait of ${member}`).toBeLessThanOrEqual(now);
      };
      const begun = (kind: CallKind, answer: CapacityAnswer, model: string, tokens: number, what: string): boolean => {
        if (!answer.granted) {
          note(`no ${answer.reason}`);
          if (answer.reason === "misconfigured")
            expect(isStopped(setting, model), `seed ${seed}, event ${event}: ${model} is fine in ${JSON.stringify(setting)}`).toBe(true);
          return false;
        }
        note(what);
        const { permit } = answer;
        if (gone.every(({ id }) => id !== permit.id)) running.set(permit.id, { permit, kind, tokens });
        calls.push({ model: permit.model, kind, at: Date.now(), tokens, requests: 1 });
        check(permit.model, kind, what);
        return true;
      };
      const report = (permit: Permit) => {
        const held = running.get(permit.id);
        const retryAfterMs = random(10) === 0 ? 1 + random(30_000) : undefined;
        const tokens = held && random(6) === 0 ? held.tokens + random(200) : undefined;
        return {
          last: { retryAfterMs, tokens },
          /** Only once the coordinator answered, and after the checks of the same burst. */
          heard: () => {
            const now = Date.now();
            if (retryAfterMs) {
              note("waits");
              waits.set(permit.model, Math.max(waits.get(permit.model) ?? 0, now + retryAfterMs));
            }
            if (held && tokens && permit.expiresAt > now) {
              note("used more");
              calls.push({ model: permit.model, kind: held.kind, at: now, tokens: tokens - held.tokens, requests: 0 });
              held.tokens = tokens;
            }
          },
        };
      };
      const act = async (): Promise<void> => {
        const dice = random(100);
        const call = { model: pick(MODELS), tokens: random(250), project: `p${random(3)}` };
        const holder = pick([...running.values()]) as { permit: Permit; kind: CallKind } | undefined;
        const woken = pick(world.woken.slice(-3)) as string | undefined;
        const background = (who: string, own: Partial<Call>) => {
          const [jobId = "", locale = ""] = who.split(" ");
          return world.capacity.acquireBackground({ ...call, ...own, jobId, locale });
        };
        if (dice < 12) {
          begun("immediate", await world.capacity.acquireImmediate({ ...call, waitMs: 0 }), call.model, call.tokens, "immediate");
        } else if (dice < 22) {
          const id = (waiterId += 1);
          const mine = pending;
          mine.add(id);
          const askedWith = setting;
          // Not awaited: it may only come when time goes on.
          void world.capacity.acquireImmediate({ ...call, waitMs: 1 + random(2 * MINUTE) }).then(
            (answer) => {
              mine.delete(id);
              // A refusal can arrive after the next deploy, with the setting it was asked with gone.
              if (setting === askedWith) begun("immediate", answer, call.model, call.tokens, "waited");
            },
            () => void mine.delete(id),
          );
        } else if (dice < 42) {
          const who = `j${random(6)} l${random(4)}`;
          asked.set(who, call);
          begun("background", await background(who, call), call.model, call.tokens, "background");
        } else if (dice < 58 && woken !== undefined) {
          const own = { ...call, ...asked.get(woken) };
          begun("background", await background(woken, own), own.model, own.tokens, "collected");
        } else if (dice < 72 && holder?.kind === "background") {
          const held = running.get(holder.permit.id);
          const { last, heard } = report(holder.permit);
          // Nothing else in this burst may touch it, and after a failed save the ledger no longer knows what it holds.
          running.delete(holder.permit.id);
          const answer = await world.capacity.renew(holder.permit, call.tokens, last);
          later.push(heard);
          if (!begun("background", answer, holder.permit.model, call.tokens, "renewed") && held) running.set(holder.permit.id, held);
        } else if (dice < 90 && holder) {
          const { last, heard } = report(holder.permit);
          gone.push(holder.permit);
          running.delete(holder.permit.id);
          await world.capacity.release(holder.permit, last);
          later.push(heard);
        } else if (gone.length > 0) {
          const permit = pick(gone);
          const { last, heard } = report(permit);
          expect(await world.capacity.release(permit, last)).toBeTypeOf("boolean");
          later.push(heard);
          note("late");
        }
      };
      const burst = async () => {
        for (const answer of await Promise.allSettled(Array.from({ length: 1 + random(4) }, act)))
          if (answer.status === "rejected" && (answer.reason as Error).name !== "CapacityUnavailableError") throw answer.reason;
        for (const heard of later) heard();
        later = [];
      };
      const restart = async (next: Setting) => {
        setting = next;
        pending = new Set();
        // A new name can only be known by a model that stays, and not in two pools by mistake. Without one, the name has to stay too.
        const canRename = ["p", "q"].filter((pool) => MODELS.some((model) => lastPool.get(model) === pool && onlyPoolOf(model) === pool));
        const before = { ...names };
        if (canRename.length === 2 && random(4) === 0) {
          note("exchanged names");
          [names.p, names.q] = [names.q as string, names.p as string];
        } else for (const pool of canRename) if (random(2) === 0) names[pool] = `${pool}${(nameId += 1)}`;
        for (const pool of canRename) {
          if (names[pool] === before[pool]) continue;
          note("renamed");
          const isOut = (model: string) => lastPool.get(model) === pool && onlyPoolOf(model) === undefined;
          if (calls.some(({ model, at }) => at > Date.now() - MINUTE && isOut(model))) note("renamed without a busy model");
        }
        await world.restart(named(setting));
        // Two deploys with no request between them look like one.
        await world.capacity.status();
        remember();
      };

      for (event = 0; event < 160; event += 1) {
        const dice = random(100);
        if (dice < 62) await burst();
        else if (dice < 67) {
          note("failures");
          await world.whileSavingFails(random(2) ? "before" : "after", burst);
        } else if (dice < 80) {
          note("regrouped");
          for (let deploys = 1 + random(3); deploys > 0; deploys -= 1) await restart(pick(SETTINGS));
        } else await world.advance(random(random(6) === 0 ? 90_000 : 12_000));
        calls = calls.filter((call) => call.at > Date.now() - 2 * MINUTE);
      }

      // Whatever the last setting is, every locale still in line is woken and answered, without asking by itself.
      // A pause takes back the slots that were offered, so all of them are woken again from here on.
      await world.capacity.pause();
      let from = world.woken.length;
      const inLine = (await world.capacity.status()).waiting.background;
      await world.capacity.resume();
      const answered = new Set<string>();
      for (let round = 0; round < 200; round += 1) {
        for (; from < world.woken.length; from += 1) {
          const who = world.woken[from] as string;
          const [jobId = "", locale = ""] = who.split(" ");
          const call = { model: "m1", project: "p0", tokens: 1, ...asked.get(who), jobId, locale };
          const answer = await world.capacity.acquireBackground(call);
          if (answer.granted) await world.capacity.release(answer.permit);
          if (answer.granted || answer.reason === "misconfigured") answered.add(who);
        }
        await world.advance(2_000);
      }
      const end = await world.capacity.status();
      expect(end.waiting, `seed ${seed}, ${JSON.stringify(setting)}: still waiting`).toEqual({ immediate: 0, background: 0 });
      expect(answered.size, `seed ${seed}, ${JSON.stringify(setting)}: woken and answered`).toBeGreaterThanOrEqual(inLine);
      expect(pending.size, `seed ${seed}: users still waiting`).toBe(0);
      seen.inLine = (seen.inLine ?? 0) + inLine;

      // And a correct setting leaves no slot taken.
      await restart(GOOD);
      await world.advance(PERMIT_MS);
      expect((await world.capacity.status()).inUse, `seed ${seed}`).toEqual({ immediate: 0, background: 0 });
    }
    // The runs prove something only if all of this happens often.
    const often = [
      "immediate",
      "waited",
      "background",
      "collected",
      "renewed",
      "regrouped",
      "renamed",
      "exchanged names",
      "renamed without a busy model",
      "late",
      "waits",
      "used more",
      "failures",
      "inLine",
    ];
    for (const what of often) expect(seen[what] ?? 0, what).toBeGreaterThan(seeds / 2);
  });
}
