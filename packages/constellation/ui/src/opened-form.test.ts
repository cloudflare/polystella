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
