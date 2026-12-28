import { describe, expect, it } from "vitest";
import { GLOBAL } from "../../tests/fixtures.js";
import { type Draft, followDrafts } from "./ticks";

const draft = (ref: string): Draft => ({ id: ref, ref, scope: GLOBAL, before: null, after: null, by: "a", at: "1", version: "v1" });
const inMobile = draft("term:m1");
const elsewhere = draft("term:p-de");

describe("followDrafts", () => {
  const refs = (drafts: Draft[]) => drafts.map((d) => d.ref);
  const ticksOf = (...drafts: Draft[]) => new Map(drafts.map((d) => [d.ref, d]));
  const edited = { ...elsewhere, version: "v2" };

  it("keeps every tick while nothing changes", () => {
    const opened = [inMobile, elsewhere];
    const { ticked, changed, gone } = followDrafts(opened, opened, ticksOf(inMobile));
    expect([[...ticked], [...changed], gone]).toEqual([[inMobile.ref], [], []]);
  });

  it("unticks only the draft that changed, and takes a new tick for what it says now", () => {
    const opened = [inMobile, elsewhere];
    const now = [inMobile, edited];
    const before = followDrafts(now, opened, ticksOf(...opened));
    expect([[...before.ticked], [...before.changed]]).toEqual([[inMobile.ref], [elsewhere.ref]]);
    const after = followDrafts(now, opened, ticksOf(inMobile, edited));
    expect([...after.ticked]).toEqual(refs(now));
    const again = followDrafts([inMobile, { ...edited, version: "v3" }], opened, ticksOf(inMobile, edited));
    expect([[...again.ticked], [...again.changed]]).toEqual([[inMobile.ref], [elsewhere.ref]]);
  });

  it("marks a draft that arrived later, was ticked and then changed", () => {
    const { ticked, changed } = followDrafts([edited], [], ticksOf(elsewhere));
    expect([[...ticked], [...changed]]).toEqual([[], [elsewhere.ref]]);
    expect([...followDrafts([edited], [], ticksOf()).changed]).toEqual([]);
  });

  it("calls a ticked draft someone else discarded and saved again changed, not gone; a new one ticked at its own version stays ticked", () => {
    const again = followDrafts([edited, inMobile], [inMobile, elsewhere], ticksOf(elsewhere, inMobile));
    expect([[...again.ticked], [...again.changed], again.gone]).toEqual([[inMobile.ref], [elsewhere.ref], []]);
    const arrived = followDrafts([inMobile, elsewhere], [inMobile], ticksOf(elsewhere));
    expect([[...arrived.ticked], [...arrived.changed], arrived.gone]).toEqual([[elsewhere.ref], [], []]);
  });

  it("names ticked drafts that are gone, and no others", () => {
    const { ticked, changed, gone } = followDrafts([], [inMobile, elsewhere], ticksOf(elsewhere));
    expect([[...ticked], [...changed], gone]).toEqual([[], [], [elsewhere]]);
  });
});
