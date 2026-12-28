import { Button, Dialog, Switch } from "@cloudflare/kumo";
import type { GlossaryEntryFlags } from "@cloudflare/polystella-core";
import { useState } from "react";
import { exampleRules } from "../../src/index.js";
import { matchingSwitches } from "./matching";
import { useStore } from "./state";
import { DialogError } from "./ui";

/** A collapsed section with the three matching switches, each showing what it does for `term`. */
export function MatchingSection({
  term,
  kind,
  flags,
  onChange,
  defaultOpen = false,
}: {
  term: string;
  kind: "dnt" | "term";
  flags: GlossaryEntryFlags;
  onChange: (flags: GlossaryEntryFlags) => void;
  defaultOpen?: boolean;
}) {
  // The draft, so rules being edited show here before they're published.
  const { draft, view } = useStore();
  return (
    <details className="mt-4 rounded-lg p-3 ring ring-kumo-hairline" open={defaultOpen}>
      <summary className="cursor-pointer text-sm font-medium">Matching</summary>
      <div className="mt-2 flex flex-col gap-3">
        {matchingSwitches(term, flags, kind, exampleRules(draft, view)).map((s) => (
          <div key={s.flag} className="flex items-start gap-3">
            <Switch
              size="sm"
              className="mt-0.5"
              aria-label={s.label}
              checked={s.on}
              onCheckedChange={(on) => onChange({ ...flags, [s.flag]: on })}
            />
            <div className="min-w-0 flex-1 text-sm">
              <div className="font-medium">
                {s.label}
                {s.follows ? <span className="font-normal text-kumo-subtle"> · follows {s.follows}</span> : null}
              </div>
              <p className="text-kumo-subtle">{s.example}</p>
              {s.hint ? <p className="text-xs text-kumo-subtle">{s.hint}</p> : null}
              {s.flag === "warnOnly" && flags.warnOnly !== undefined ? (
                <button
                  type="button"
                  className="cursor-pointer text-xs text-kumo-subtle underline"
                  onClick={() => onChange({ ...flags, warnOnly: undefined })}
                >
                  Follow Match other forms again
                </button>
              ) : null}
            </div>
          </div>
        ))}
      </div>
    </details>
  );
}

/** Edits an existing entry's matching flags in a dialog. */
export function MatchingDialog<T extends GlossaryEntryFlags>({
  term,
  kind,
  flags,
  onSave,
}: {
  term: string;
  kind: "dnt" | "term";
  /** The entry with its flags. `onSave` gets it back as it was when the dialog opened. */
  flags: T;
  onSave: (flags: GlossaryEntryFlags, opened: T) => Promise<boolean>;
}) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [draft, setDraft] = useState<GlossaryEntryFlags>(flags);
  const [opened, setOpened] = useState(flags);
  return (
    <Dialog.Root
      open={open}
      onOpenChange={(o) => {
        if (o) {
          setDraft(flags);
          setOpened(flags);
        }
        if (o || !busy) setOpen(o);
      }}
    >
      <Dialog.Trigger
        render={
          <Button size="sm" variant="primary">
            Matching
          </Button>
        }
      />
      <Dialog className="p-6" size="lg">
        <Dialog.Title className="text-lg font-semibold">Matching for {term}</Dialog.Title>
        <MatchingSection term={term} kind={kind} flags={draft} onChange={setDraft} defaultOpen />
        <DialogError />
        <div className="mt-5 flex items-center justify-end gap-2">
          <Dialog.Close render={<Button variant="ghost">Cancel</Button>} />
          <Button
            variant="primary"
            loading={busy}
            onClick={async () => {
              setBusy(true);
              const saved = await onSave(draft, opened);
              setBusy(false);
              if (saved) setOpen(false);
            }}
          >
            Save
          </Button>
        </div>
      </Dialog>
    </Dialog.Root>
  );
}
