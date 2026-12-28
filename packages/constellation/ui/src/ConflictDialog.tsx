import { Button, Dialog } from "@cloudflare/kumo";
import { useRef } from "react";
import type { Entity } from "../../src/index.js";
import type { EntriesNow } from "../../src/server/handler.js";
import { linesOf, otherText, titleOf } from "./describe";
import { useStore } from "./state";
import type { SeenItem } from "./sync";

/** Entries of a save that someone else changed. `choose(true)` saves these over theirs. */
export interface Conflict {
  items: SeenItem[];
  now: EntriesNow;
  choose: (mine: boolean) => void;
}

// An import can hold thousands. One choice covers them all, so the rest is only counted.
const SHOWN = 20;

const textOf = (e: Entity): string => linesOf(e).join("\n");

/** Shows both texts and waits for a choice: neither Escape nor a click outside closes it, since either would be a guess. */
export function ConflictDialog({ conflict }: { conflict: Conflict | null }) {
  const keep = useRef<HTMLButtonElement>(null);
  return (
    <Dialog.Root role="alertdialog" open={conflict !== null}>
      <Dialog className="max-h-[90vh] overflow-y-auto p-6" size="xl" initialFocus={keep}>
        {conflict ? <Choice {...conflict} keep={keep} /> : null}
      </Dialog>
    </Dialog.Root>
  );
}

function Choice({ items, now, choose, keep }: Conflict & { keep: React.RefObject<HTMLButtonElement | null> }) {
  const { server } = useStore();
  const more = items.length - SHOWN;
  return (
    <>
      <Dialog.Title className="text-lg font-semibold">
        {items.length === 1 ? "This changed while you were editing" : `${items.length} entries changed while you were editing`}
      </Dialog.Title>
      <Dialog.Description className="mt-1 text-sm text-kumo-subtle">
        Nothing of yours is saved yet. {items.length === 1 ? "Choose which text to keep." : "Choose which texts to keep, for all of them."}
      </Dialog.Description>
      <ul className="mt-4 flex flex-col gap-5">
        {items.slice(0, SHOWN).map(({ ref, after, base }) => {
          const { who, text } = otherText(server, ref, now);
          const subject = after ?? text ?? base;
          const looksTheSame = text !== null && after !== null && textOf(text) === textOf(after);
          return (
            <li key={ref}>
              <p className="font-medium">{subject ? titleOf(subject) : ref}</p>
              <p className="text-sm text-kumo-subtle">{who}</p>
              <div className="mt-2 grid gap-3 sm:grid-cols-2">
                <Version label="Saved now" text={text} />
                <Version label="Yours" text={after} />
              </div>
              {looksTheSame ? <p className="mt-1 text-sm text-kumo-subtle">They differ in a detail that isn't shown here.</p> : null}
            </li>
          );
        })}
      </ul>
      {more > 0 ? <p className="mt-4 text-sm text-kumo-subtle">and {more} more</p> : null}
      <div className="mt-6 flex flex-wrap justify-end gap-2">
        <Button ref={keep} onClick={() => choose(false)}>
          Keep what's saved
        </Button>
        <Button variant="primary" onClick={() => choose(true)}>
          Save mine instead
        </Button>
      </div>
    </>
  );
}

function Version({ label, text }: { label: string; text: Entity | null }) {
  return (
    <section aria-label={label} className="min-w-0 rounded-lg p-3 text-sm ring ring-kumo-hairline">
      <h3 className="text-xs font-medium text-kumo-subtle">{label}</h3>
      <div className="mt-1 max-h-64 overflow-y-auto break-words whitespace-pre-wrap" tabIndex={0}>
        {text ? textOf(text) : <span className="text-kumo-subtle">Deleted</span>}
      </div>
    </section>
  );
}
