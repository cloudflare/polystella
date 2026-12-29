import { describe, expect, it } from "vitest";
import { type OpenedForm, afterSave, following } from "./opened-form";

type Rules = { words: string[] } | undefined;
const toForm = (rules: Rules): string => (rules?.words ?? ["built in"]).join("\n");
const opened = (rules: Rules): OpenedForm<Rules, string> => ({ opened: rules, form: toForm(rules) });

const MINE = { words: ["child, children"] };
const THEIRS = { words: ["foot, feet"] };

describe("a form whose entry someone else changes", () => {
  it("shows their text while nothing was typed, also when they added or removed the entry", () => {
    for (const [before, now] of [
      [MINE, THEIRS],
      [undefined, THEIRS],
      [MINE, undefined],
    ] satisfies [Rules, Rules][])
      expect(following(opened(before), now, toForm)).toEqual(opened(now));
  });

  it("keeps what was typed, with the text it was opened with, so the save asks first", () => {
    for (const before of [MINE, undefined]) {
      const typing = { opened: before, form: "typed" };
      expect(following(typing, THEIRS, toForm)).toBe(typing);
      expect(following(typing, undefined, toForm)).toBe(typing);
    }
  });

  it("goes back to following once what was typed is taken back", () => {
    expect(following({ opened: MINE, form: toForm(MINE) }, THEIRS, toForm)).toEqual(opened(THEIRS));
  });
});

describe("a form after its save", () => {
  it("shows the saved text and follows it, so tidying by the server isn't an edit", () => {
    const saved = afterSave({ opened: undefined, form: " child,children" }, " child,children", MINE, toForm);
    expect(saved).toEqual(opened(MINE));
    expect(following(saved, { words: ["children, child"] }, toForm)).toEqual(opened({ words: ["children, child"] }));
  });

  it("keeps what was typed while the save was on its way, as an edit of the saved text", () => {
    const typedOn = afterSave({ opened: undefined, form: "child, children, kid" }, "child, children", MINE, toForm);
    expect(typedOn).toEqual({ opened: MINE, form: "child, children, kid" });
    expect(following(typedOn, MINE, toForm)).toBe(typedOn);
  });
});

describe("a form through any order of typing, their edits, its saves and refusals", () => {
  const EVENTS = ["type x", "type y", "type back", "theirs a", "theirs b", "send", "answer", "refuse"] as const;
  type Event = (typeof EVENTS)[number];
  const THEIRS_A: Rules = { words: ["a"] };
  const THEIRS_B: Rules = { words: ["b"] };

  /** Plays one order of events. The state is only written by typing and by a save's answer, as the hook does. */
  function play(order: readonly Event[]) {
    let current: Rules = MINE;
    let state = opened(current);
    let typed: string | null = null;
    const sent: { text: string; saved: Rules }[] = [];
    const view = () => following(state, current, toForm);
    for (const [step, event] of order.entries()) {
      const now = view();
      const where = order.slice(0, step + 1).join(", ");
      if (event.startsWith("type ")) {
        typed = event === "type back" ? null : event.slice(5);
        state = { opened: now.opened, form: typed ?? toForm(now.opened) };
      } else if (event.startsWith("theirs ")) current = event === "theirs a" ? THEIRS_A : THEIRS_B;
      // Nothing can be saved that wasn't typed.
      else if (event === "send") {
        if (now.form !== toForm(now.opened)) sent.push({ text: now.form, saved: { words: [`${now.form}, tidied`] } });
      } else if (event === "refuse") sent.shift();
      else if (sent[0]) {
        const answered = sent.shift() as (typeof sent)[number];
        state = afterSave(state, answered.text, answered.saved, toForm);
        current = answered.saved;
        // Typing back what the form opened with is the same as not typing.
        if (now.form === answered.text) typed = null;
        expect(view(), where).toEqual(typed === null ? opened(answered.saved) : { opened: answered.saved, form: typed });
      }
      const after = view();
      // What was typed stays whatever they do; what wasn't follows them.
      if (typed !== null) expect(after.form, where).toBe(typed);
      else expect(after, where).toEqual(opened(current));
    }
  }

  // The hook's stored state still names the text from before their edit, because nothing was typed since.
  it("keeps showing their text when a save is answered after typing was taken back and they edited", () => {
    const sent = "x";
    const stored = { opened: MINE, form: toForm(MINE) };
    expect(following(afterSave(stored, sent, { words: ["x, tidied"] }, toForm), THEIRS_A, toForm).form).toBe(toForm(THEIRS_A));
  });

  it("never loses what was typed, and shows their text in a form nobody typed in", () => {
    const orders: Event[][] = [[]];
    for (let length = 0; length < 5; length++)
      for (const order of orders.filter((o) => o.length === length)) for (const event of EVENTS) orders.push([...order, event]);
    for (const order of orders) play(order);
    expect(orders.length).toBeGreaterThan(30_000);
  });
});
