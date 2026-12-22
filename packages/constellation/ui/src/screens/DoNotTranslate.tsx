import { Badge, Button, Checkbox, Dialog, Input, InputArea, Switch, Table, Tabs } from "@cloudflare/kumo";
import {
  ArrowCounterClockwiseIcon,
  DownloadSimpleIcon,
  MagnifyingGlassIcon,
  MinusCircleIcon,
  PlusIcon,
  TrashIcon,
  UploadSimpleIcon,
} from "@phosphor-icons/react";
import { useRef, useState } from "react";
import {
  ALL_LOCALES,
  type DntEntry,
  type EffectiveDnt,
  type Entity,
  effectiveDnt,
  entityRef,
  pluralsOn,
  sameScope,
  scopeKey,
} from "../../../src/index.js";
import { newId, saveFile, useStore } from "../state";
import { Card, ScopeBadge, SectionHeader, Stat } from "../ui";

type Filter = "all" | "added" | "removed" | "exceptions" | "warnings";

const dntRef = (entry: DntEntry): string => entityRef({ kind: "dnt", value: entry });

/** Reads the picked file as JSON, telling the user when it isn't. Clears the input so the same file can be picked again. */
async function readPickedJson(input: HTMLInputElement, fail: (message: string) => void): Promise<unknown> {
  const file = input.files?.[0];
  input.value = "";
  if (!file) return undefined;
  try {
    return JSON.parse(await file.text());
  } catch {
    fail(`${file.name} isn't valid JSON.`);
    return undefined;
  }
}

export function DoNotTranslate() {
  const { draft, view, label: labelOf, save, remove, setError } = useStore();
  const rows = effectiveDnt(draft.dnt, draft.terms, view, draft.projects);
  const removing = new Set(rows.flatMap((r) => (r.removedBy ? [r.removedBy.id] : [])));
  // Removals here that match nothing inherited don't show as rows, so they get their own list.
  const unmatchedRemovals = draft.dnt.filter((d) => sameScope(d.scope, view) && d.action === "remove" && !removing.has(d.id));
  const [filter, setFilter] = useState<Filter>("all");
  const [query, setQuery] = useState("");
  const fileInput = useRef<HTMLInputElement>(null);
  const label = labelOf(view);

  const isOwn = (r: EffectiveDnt) => sameScope(r.entry.scope, view);
  const removedHere = (r: EffectiveDnt) => r.removedBy !== undefined && sameScope(r.removedBy.scope, view);
  const counts: Record<Filter, number> = {
    all: rows.filter((r) => !r.removedBy).length,
    added: rows.filter(isOwn).length,
    removed: rows.filter(removedHere).length + unmatchedRemovals.length,
    exceptions: rows.filter((r) => r.beatenBy && !r.removedBy).length,
    warnings: rows.filter((r) => r.duplicateOf && !r.removedBy).length,
  };
  const shown = rows.filter((r) => {
    if (query && !r.entry.term.toLowerCase().includes(query.toLowerCase())) return false;
    if (filter === "added") return isOwn(r);
    if (filter === "removed") return removedHere(r);
    if (filter === "exceptions") return r.beatenBy && !r.removedBy;
    if (filter === "warnings") return r.duplicateOf && !r.removedBy;
    return !r.removedBy || removedHere(r);
  });
  const exists = (term: string) => rows.some((r) => !r.removedBy && r.entry.term.toLowerCase() === term.trim().toLowerCase());

  const addTerms = (terms: string[], matchCase: boolean, plurals: boolean): Promise<boolean> =>
    save(...terms.map((term): Entity => ({ kind: "dnt", value: { id: newId(), scope: view, term, matchCase, plurals, action: "add" } })));

  const removeHere = (entry: DntEntry) =>
    save({ kind: "dnt", value: { id: newId(), scope: view, term: entry.term, matchCase: false, action: "remove" } });

  const importFile = async (input: HTMLInputElement) => {
    const parsed = await readPickedJson(input, setError);
    if (parsed === undefined) return;
    if (!Array.isArray(parsed)) return setError('Expected a JSON list of terms, like ["Acme Cloud", "WidgetDB"].');
    const terms = parsed.filter((t): t is string => typeof t === "string" && t.trim() !== "").map((t) => t.trim());
    await addTerms(
      terms.filter((t, i) => !exists(t) && terms.findIndex((o) => o.toLowerCase() === t.toLowerCase()) === i),
      false,
      false,
    );
  };

  return (
    <Card>
      <SectionHeader
        title={`Do not translate · ${label}`}
        sub={
          view.locale === ALL_LOCALES
            ? "Terms the model keeps in English. Locale and project layers can add or remove terms."
            : "Everything that applies here. A preferred translation in Terminology wins over this list."
        }
        actions={
          <>
            <AddTermsDialog label={label} exists={exists} onAdd={addTerms} />
            <input ref={fileInput} type="file" accept="application/json" hidden onChange={(e) => void importFile(e.currentTarget)} />
            <Button size="sm" icon={<UploadSimpleIcon />} onClick={() => fileInput.current?.click()}>
              Import JSON
            </Button>
            <Button
              size="sm"
              icon={<DownloadSimpleIcon />}
              onClick={() =>
                saveFile(
                  new Blob(
                    [
                      JSON.stringify(
                        rows.filter((r) => !r.removedBy && !r.beatenBy).map((r) => r.entry.term),
                        null,
                        2,
                      ),
                    ],
                    {
                      type: "application/json",
                    },
                  ),
                  `do-not-translate.${scopeKey(view).replaceAll(":", ".")}.json`,
                )
              }
            >
              Export JSON
            </Button>
          </>
        }
      />
      <div className="mt-3 flex flex-wrap gap-6">
        <Stat value={counts.all} label="terms apply here" />
        <Stat value={counts.added} label={`added in ${label}`} />
        <Stat value={counts.exceptions} label="won by Terminology" />
        <Stat value={counts.warnings} label="terms with a case duplicate" />
      </div>

      <div className="mt-4 flex flex-wrap items-center gap-2">
        <Tabs
          variant="segmented"
          size="sm"
          value={filter}
          onValueChange={(v) => setFilter(v as Filter)}
          tabs={(
            [
              ["all", "All"],
              ["added", "Added here"],
              ["removed", "Removed here"],
              ["exceptions", "Won by Terminology"],
              ["warnings", "Warnings"],
            ] as const
          ).map(([value, text]) => ({
            value,
            label: (
              <span>
                {text} <span className="text-kumo-subtle tabular-nums">{counts[value]}</span>
              </span>
            ),
          }))}
        />
        <div className="relative min-w-48 flex-1">
          <MagnifyingGlassIcon className="pointer-events-none absolute top-1/2 left-2.5 -translate-y-1/2 text-kumo-subtle" size={14} />
          <Input
            size="sm"
            className="w-full pl-8"
            aria-label="Search terms"
            placeholder="Search terms"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
        </div>
      </div>

      <div className="mt-3 overflow-x-auto">
        <Table>
          <Table.Header>
            <Table.Row>
              <Table.Head>Term</Table.Head>
              <Table.Head>From</Table.Head>
              <Table.Head title="Match case">Match case</Table.Head>
              <Table.Head title="Also match plural forms">Plurals</Table.Head>
              <Table.Head />
            </Table.Row>
          </Table.Header>
          <Table.Body>
            {shown.map((r) => (
              <Table.Row key={r.entry.id}>
                <Table.Cell>
                  <span className={`font-medium ${r.removedBy ? "text-kumo-subtle line-through" : ""}`}>{r.entry.term}</span>
                  <div className="mt-1 flex flex-wrap gap-1">
                    {r.beatenBy ? <Badge variant="info">Terminology wins: “{r.beatenBy.translation}”</Badge> : null}
                    {r.duplicateOf ? <Badge variant="warning">Same as “{r.duplicateOf}” apart from case</Badge> : null}
                    {r.removedBy ? <Badge variant="neutral">Removed for {label}</Badge> : null}
                  </div>
                </Table.Cell>
                <Table.Cell>
                  {isOwn(r) ? <span className="text-sm text-kumo-subtle">This layer</span> : <ScopeBadge scope={r.entry.scope} />}
                </Table.Cell>
                <Table.Cell>
                  <Switch
                    size="sm"
                    aria-label={`Match case for ${r.entry.term}`}
                    checked={r.entry.matchCase}
                    disabled={!isOwn(r)}
                    onCheckedChange={() => save({ kind: "dnt", value: { ...r.entry, matchCase: !r.entry.matchCase } })}
                  />
                </Table.Cell>
                <Table.Cell>
                  <Switch
                    size="sm"
                    aria-label={`Match plurals for ${r.entry.term}`}
                    checked={pluralsOn(r.entry)}
                    disabled={!isOwn(r)}
                    onCheckedChange={() => save({ kind: "dnt", value: { ...r.entry, plurals: !pluralsOn(r.entry) } })}
                  />
                </Table.Cell>
                <Table.Cell className="text-right">
                  {isOwn(r) ? (
                    <Button size="xs" variant="ghost" icon={<TrashIcon />} onClick={() => remove(dntRef(r.entry))}>
                      Delete
                    </Button>
                  ) : r.removedBy ? (
                    <Button
                      size="xs"
                      variant="ghost"
                      icon={<ArrowCounterClockwiseIcon />}
                      onClick={() => r.removedBy && remove(dntRef(r.removedBy))}
                    >
                      Undo
                    </Button>
                  ) : (
                    <Button size="xs" variant="ghost" icon={<MinusCircleIcon />} onClick={() => removeHere(r.entry)}>
                      Remove for {label}
                    </Button>
                  )}
                </Table.Cell>
              </Table.Row>
            ))}
          </Table.Body>
        </Table>
        {shown.length === 0 ? <p className="p-4 text-center text-sm text-kumo-subtle">No terms match.</p> : null}
      </div>
      {(filter === "all" || filter === "removed") && unmatchedRemovals.length > 0 ? (
        <div className="mt-4 border-t border-kumo-hairline pt-3">
          <p className="text-sm font-medium">
            Removed here <span className="font-normal text-kumo-subtle">· nothing inherited matches these right now</span>
          </p>
          <ul className="mt-1 flex flex-col">
            {unmatchedRemovals.map((d) => (
              <li key={d.id} className="flex items-center gap-2 py-1 text-sm">
                <span className="flex-1 text-kumo-subtle line-through">{d.term}</span>
                <Button size="xs" variant="ghost" icon={<TrashIcon />} onClick={() => remove(dntRef(d))}>
                  Delete
                </Button>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </Card>
  );
}

function AddTermsDialog({
  label,
  exists,
  onAdd,
}: {
  label: string;
  exists: (term: string) => boolean;
  onAdd: (terms: string[], matchCase: boolean, plurals: boolean) => Promise<boolean>;
}) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [text, setText] = useState("");
  const [matchCase, setMatchCase] = useState(false);
  const [plurals, setPlurals] = useState(false);
  const lines = text
    .split("\n")
    .map((t) => t.trim())
    .filter(Boolean);
  const terms = lines.filter((t, i) => lines.findIndex((o) => o.toLowerCase() === t.toLowerCase()) === i);
  const fresh = terms.filter((t) => !exists(t));

  const close = () => {
    setOpen(false);
    setText("");
    setMatchCase(false);
    setPlurals(false);
  };

  return (
    <Dialog.Root
      open={open}
      onOpenChange={(o) => {
        // Closing mid-save would clear the rows a failed save needs to keep.
        if (o) setOpen(true);
        else if (!busy) close();
      }}
    >
      <Dialog.Trigger
        render={
          <Button size="sm" variant="primary" icon={<PlusIcon />}>
            Add terms
          </Button>
        }
      />
      <Dialog className="p-6" size="lg">
        <Dialog.Title className="text-lg font-semibold">Add to Do not translate</Dialog.Title>
        <Dialog.Description className="mt-1 text-sm text-kumo-subtle">
          Adds to {label}. One term per line, or paste a whole list.
        </Dialog.Description>
        <InputArea
          className="mt-4 font-mono"
          rows={6}
          label="Terms"
          placeholder={"Acme Cloud\nWidgetDB\nOAuth"}
          value={text}
          onValueChange={setText}
        />
        <div className="mt-3 flex flex-wrap gap-4">
          <Checkbox label="Match case for all of these" checked={matchCase} onCheckedChange={(c) => setMatchCase(c)} />
          <Checkbox label="Also match plurals" checked={plurals} onCheckedChange={(c) => setPlurals(c)} />
        </div>
        {terms.length > 0 ? (
          <div className="mt-3 flex flex-wrap gap-1.5">
            {terms.map((t) =>
              exists(t) ? (
                <Badge key={t} variant="neutral">
                  <span className="line-through">{t}</span>&nbsp;already on the list
                </Badge>
              ) : (
                <Badge key={t} variant="outline">
                  {t}
                </Badge>
              ),
            )}
          </div>
        ) : null}
        <div className="mt-5 flex items-center justify-end gap-2">
          <Dialog.Close render={<Button variant="ghost">Cancel</Button>} />
          <Button
            variant="primary"
            disabled={fresh.length === 0 || busy}
            loading={busy}
            onClick={async () => {
              setBusy(true);
              const added = await onAdd(fresh, matchCase, plurals);
              setBusy(false);
              if (added) close();
            }}
          >
            {fresh.length > 1 ? `Add ${fresh.length} terms` : "Add term"}
          </Button>
        </div>
      </Dialog>
    </Dialog.Root>
  );
}
