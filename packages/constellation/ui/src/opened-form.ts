import { useState } from "react";

/** What a form shows, and the text of its entry when someone started typing in it. */
export interface OpenedForm<Value, Form> {
  opened: Value;
  form: Form;
}

const same = (a: unknown, b: unknown): boolean => JSON.stringify([a]) === JSON.stringify([b]);

/** The form once its entry says `current`: that text, unless someone typed something, which nobody else's edit may replace. */
export const following = <Value, Form>(
  state: OpenedForm<Value, Form>,
  current: Value,
  toForm: (value: Value) => Form,
): OpenedForm<Value, Form> => (same(state.form, toForm(state.opened)) ? { opened: current, form: toForm(current) } : state);

/** The form after `sent` was saved as `saved`. What was typed since then stays, and counts as an edit of `saved`. */
export const afterSave = <Value, Form>(
  state: OpenedForm<Value, Form>,
  sent: Form,
  saved: Value,
  toForm: (value: Value) => Form,
): OpenedForm<Value, Form> => ({ opened: saved, form: same(state.form, sent) ? toForm(saved) : state.form });

/** The form of an entry that others can change while it's open. A save sends `opened` along, so its person is asked first. */
export function useOpenedForm<Value, Form>(current: Value, toForm: (value: Value) => Form) {
  const [state, setState] = useState<OpenedForm<Value, Form>>(() => ({ opened: current, form: toForm(current) }));
  const { opened, form } = following(state, current, toForm);
  return {
    opened,
    form,
    edited: !same(form, toForm(opened)),
    setForm: (next: Form) => setState({ opened, form: next }),
    reset: () => setState({ opened: current, form: toForm(current) }),
    saved: (value: Value) => setState((now) => afterSave(now, form, value, toForm)),
  };
}
