import { Badge, Button, Dialog, Input, InputArea, Table, Tabs } from "@cloudflare/kumo";
import { DownloadSimpleIcon, MagnifyingGlassIcon, PlusIcon, TrashIcon, UploadSimpleIcon } from "@phosphor-icons/react";
import { type GlossaryEntryFlags, entryFlag } from "@cloudflare/polystella-core";
import { useRef, useState } from "react";
import {
  ALL_LOCALES,
  type DntEntry,
  type EffectiveDnt,
  type Entity,
  effectiveDnt,
  entityRef,
  ignoresCase,
  sameScope,
  scopeKey,
  termsOverlap,
  translationsOf,
} from "../../../src/index.js";
import { offText, refHere } from "../describe";
import { MatchingDialog, MatchingSection } from "../MatchingControls";
import { newId, saveFile, useStore } from "../state";
import { Card, EntryStateButton, ReviewNote, ScopeBadge, SectionHeader, Stat, UnmatchedMarkers } from "../ui";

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
  const rows = effectiveDnt(draft.dnt, draft.terms, view, draft.projects, draft.markers, { includeOff: true });
  const [filter, setFilter] = useState<Filter>("all");
  const [query, setQuery] = useState("");
  const fileInput = useRef<HTMLInputElement>(null);
  const label = labelOf(view);

  const isOwn = (r: EffectiveDnt) => sameScope(r.entry.scope, view);
  const offHere = (r: EffectiveDnt) => typeof r.offBy === "object" && sameScope(r.offBy.scope, view);
  const counts: Record<Filter, number> = {
    all: rows.filter((r) => !r.offBy).length,
    added: rows.filter(isOwn).length,
    removed: rows.filter(offHere).length,
    exceptions: rows.filter((r) => r.beatenBy && !r.offBy).length,
    warnings: rows.filter((r) => r.duplicateOf && !r.offBy).length,
  };
  const shown = rows.filter((r) => {
    if (query && !r.entry.term.toLowerCase().includes(query.toLowerCase())) return false;
    if (filter === "added") return isOwn(r);
    if (filter === "removed") return offHere(r);
    if (filter === "exceptions") return r.beatenBy && !r.offBy;
    if (filter === "warnings") return r.duplicateOf && !r.offBy;
    return true;
  });
  // Two entries clash when they can match the same text, so with exact case "api" and "API" can both be listed.
  const exists = (term: string, ignoreCase: boolean) =>
    rows.some((r) => !r.offBy && termsOverlap(r.entry.term, ignoresCase(r.entry), term.trim(), ignoreCase));

  const addTerms = (terms: string[], flags: GlossaryEntryFlags): Promise<boolean> =>
    save(...terms.map((term): Entity => ({ kind: "dnt", value: { id: newId(), scope: view, term, ...flags } })));

  const importFile = async (input: HTMLInputElement) => {
    const parsed = await readPickedJson(input, setError);
    if (parsed === undefined) return;
    if (!Array.isArray(parsed)) return setError('Expected a JSON list of terms, like ["Acme Cloud", "WidgetDB"].');
    const terms = parsed.filter((t): t is string => typeof t === "string" && t.trim() !== "").map((t) => t.trim());
    await addTerms(
      terms.filter((t, i) => !exists(t, false) && terms.findIndex((o) => o === t) === i),
      {},
    );
  };

  return (
    <Card>
      <SectionHeader
        title={`Do not translate · ${label}`}
        sub={
          view.locale === ALL_LOCALES
            ? "Terms the model keeps in English. Locale and project layers can add terms, or turn inherited ones off."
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
                        rows.filter((r) => !r.offBy && !r.beatenBy).map((r) => r.entry.term),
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
              ["removed", "Turned off here"],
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
              <Table.Head />
            </Table.Row>
          </Table.Header>
          <Table.Body>
            {shown.map((r) => (
              <Table.Row key={r.entry.id}>
                <Table.Cell>
                  <span className={`font-medium ${r.offBy ? "text-kumo-subtle line-through" : ""}`}>{r.entry.term}</span>
                  <div className="mt-1 flex flex-wrap gap-1">
                    {r.beatenBy ? <Badge variant="info">Terminology wins: “{translationsOf(r.beatenBy).join(" · ")}”</Badge> : null}
                    {r.duplicateOf ? <Badge variant="warning">Same as “{r.duplicateOf}” apart from case</Badge> : null}
                    {r.offBy ? <Badge variant="neutral">{offText(r.offBy, draft.projects)}</Badge> : null}
                  </div>
                  <ReviewNote flagRef={refHere("dnt", r, view)} />
                </Table.Cell>
                <Table.Cell>
                  {isOwn(r) ? <span className="text-sm text-kumo-subtle">This layer</span> : <ScopeBadge scope={r.entry.scope} />}
                </Table.Cell>
                <Table.Cell className="text-right whitespace-nowrap">
                  {isOwn(r) ? (
                    <div className="flex justify-end gap-1">
                      <MatchingDialog
                        term={r.entry.term}
                        kind="dnt"
                        flags={r.entry}
                        onSave={({ ignoreCase, inflections, warnOnly }) =>
                          save({ kind: "dnt", value: { ...r.entry, ignoreCase, inflections, warnOnly } })
                        }
                      />
                      <Button size="xs" variant="ghost" icon={<TrashIcon />} onClick={() => remove(dntRef(r.entry))}>
                        {r.replaces.length > 0 ? "Reset" : "Delete"}
                      </Button>
                    </div>
                  ) : (
                    <EntryStateButton list="dnt" row={r} />
                  )}
                </Table.Cell>
              </Table.Row>
            ))}
          </Table.Body>
        </Table>
        {shown.length === 0 ? <p className="p-4 text-center text-sm text-kumo-subtle">No terms match.</p> : null}
      </div>
      {filter === "all" || filter === "removed" ? <UnmatchedMarkers list="dnt" rows={rows} /> : null}
    </Card>
  );
}

function AddTermsDialog({
  label,
  exists,
  onAdd,
}: {
  label: string;
  exists: (term: string, ignoreCase: boolean) => boolean;
  onAdd: (terms: string[], flags: GlossaryEntryFlags) => Promise<boolean>;
}) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [text, setText] = useState("");
  const [flags, setFlags] = useState<GlossaryEntryFlags>({});
  const lines = text
    .split("\n")
    .map((t) => t.trim())
    .filter(Boolean);
  const ignoreCase = entryFlag(flags, "ignoreCase");
  const terms = lines.filter((t, i) => lines.findIndex((o) => termsOverlap(o, ignoreCase, t, ignoreCase)) === i);
  const fresh = terms.filter((t) => !exists(t, ignoreCase));

  const close = () => {
    setOpen(false);
    setText("");
    setFlags({});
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
        <MatchingSection term={terms[0] ?? "Acme Cloud"} kind="dnt" flags={flags} onChange={setFlags} />
        {terms.length > 0 ? (
          <div className="mt-3 flex flex-wrap gap-1.5">
            {terms.map((t) =>
              exists(t, ignoreCase) ? (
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
              const added = await onAdd(fresh, flags);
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
