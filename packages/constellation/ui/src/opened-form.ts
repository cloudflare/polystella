import { useState } from "react";

/** What a form shows, and the text of its entry when someone started typing in it. */
export interface OpenedForm<Value, Form> {
  opened: Value;
  form: Form;
}

const same = (a: unknown, b: unknown): boolean => JSON.stringify([a]) === JSON.stringify([b]);

/** Whether the form says what it opened with, also when someone typed something and took it back. */
const untouched = <Value, Form>({ opened, form }: OpenedForm<Value, Form>, toForm: (value: Value) => Form): boolean =>
  same(form, toForm(opened));

/** The form once its entry says `current`: that text, unless someone typed something, which nobody else's edit may replace. */
export const following = <Value, Form>(
  state: OpenedForm<Value, Form>,
  current: Value,
  toForm: (value: Value) => Form,
): OpenedForm<Value, Form> => (untouched(state, toForm) ? { opened: current, form: toForm(current) } : state);

/** The form after `sent` was saved as `saved`. What was typed since then stays, and counts as an edit of `saved`. */
export const afterSave = <Value, Form>(
  state: OpenedForm<Value, Form>,
  sent: Form,
  saved: Value,
  toForm: (value: Value) => Form,
): OpenedForm<Value, Form> => ({ opened: saved, form: same(state.form, sent) || untouched(state, toForm) ? toForm(saved) : state.form });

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
