import { Button, Dialog, Input, Radio } from "@cloudflare/kumo";
import { ArrowSquareOutIcon, PencilSimpleIcon, PlusIcon, TrashIcon } from "@phosphor-icons/react";
import { useMemo, useState } from "react";
import {
  type Rule,
  SHARED,
  type SendMode,
  effectiveRules,
  entityRef,
  layersFor,
  rulePattern,
  sameScope,
  scopeKey,
} from "../../../src/index.js";
import {
  EmptyDetail,
  EntryDetail,
  EntryRowButton,
  ListDetail,
  RowBadges,
  ShowDetailsSwitch,
  usePending,
  useRowSelection,
  useShowDetails,
} from "../EntryParts";
import { MarkdownEditor } from "../MarkdownEditor";
import { offText } from "../describe";
import { type EntryRow, offCount, rowKey, ruleRows, visibleRows } from "../glossary-view";
import { newId, useStore } from "../state";
import { Card, EntryStateButton, ScopeBadge, SectionHeader, UnmatchedMarkers } from "../ui";

const SEND_LABEL: Record<SendMode, string> = { always: "Always", contains: "When text contains", matches: "When text matches" };

const escapeRegExp = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function ruleApplies(r: Rule, text: string): boolean {
  if (r.send === "always") return true;
  if (r.send === "contains")
    return r.terms.some((t) => t && new RegExp(`(^|[^\\p{L}\\p{N}])${escapeRegExp(t)}($|[^\\p{L}\\p{N}])`, "iu").test(text));
  return rulePattern(r.pattern)?.test(text) ?? false;
}

const ruleRef = (rule: Rule): string => entityRef({ kind: "rule", value: rule });

export function Rules() {
  const { draft, view, label, setView } = useStore();
  const rows = useMemo(
    () => ruleRows(effectiveRules(draft.rules, view, draft.projects, draft.markers, { includeOff: true })),
    [draft, view],
  );
  const pending = usePending();
  const [showDetails, setShowDetails] = useShowDetails();
  const { selected, select, close, list, rowRef } = useRowSelection(view);
  const [sample, setSample] = useState("Upgrade to the Business plan before 14:30 on the settings page.");
  // A new rule or override belongs to the view it was started in; switching view drops it.
  const [started, setStarted] = useState<Rule | null>(null);
  const startedHere = started && sameScope(started.scope, view) ? started : undefined;

  const current = selected === null ? undefined : rows.find((r) => rowKey(r) === selected);
  const visible = visibleRows(rows, view, pending, { showDetails, selected });
  const projectOff = view.project !== SHARED && draft.projects[view.project]?.useShared.rules === false;

  const startNew = () => {
    setStarted({ id: newId(), ruleId: newId(), scope: view, category: "", instruction: "", send: "always", terms: [], pattern: "" });
    select(null);
  };
  const done = (ruleId?: string) => {
    setStarted(null);
    if (ruleId) select(ruleId);
    else close();
  };

  return (
    <ListDetail
      list={
        <div className="flex flex-col gap-3">
          <Card>
            <SectionHeader
              title={`Rules · ${label(view)}`}
              sub="Style instructions for the model. Higher layers replace lower ones with the same rule."
              actions={
                <Button size="sm" icon={<PlusIcon />} onClick={startNew}>
                  Add rule
                </Button>
              }
            />
            <div className="mt-3 flex justify-end">
              <ShowDetailsSwitch on={showDetails} onChange={setShowDetails} off={offCount(rows)} />
            </div>
            {projectOff ? (
              <p className="mt-2 text-xs text-kumo-warning">
                This project switched off shared rules. Show details lists them, and you can turn one on here to use it anyway.
              </p>
            ) : null}
            <ul ref={list} tabIndex={-1} aria-label="Rules" className="mt-2 flex flex-col gap-1 outline-none">
              {visible.map((row) => {
                const key = rowKey(row);
                const rule = row.entry;
                return (
                  <EntryRowButton
                    key={key}
                    selected={!startedHere && selected === key}
                    dimmed={showDetails && row.offBy !== undefined}
                    rowRef={rowRef(key)}
                    onSelect={() => {
                      setStarted(null);
                      select(key);
                    }}
                  >
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="font-medium">{rule.category}</span>
                      <RowBadges row={row} view={view} pending={pending} showDetails={showDetails} />
                      <span className="flex-1" />
                      <span className="text-xs text-kumo-subtle">{SEND_LABEL[rule.send]}</span>
                    </div>
                    <span className="mt-0.5 block truncate text-sm text-kumo-subtle">
                      {rule.instruction
                        .replace(/^\s*- /gm, "")
                        .replace(/\*\*(\S[^*]*?)\*\*/g, "$1")
                        .replace(/`/g, "")}
                    </span>
                  </EntryRowButton>
                );
              })}
            </ul>
            {visible.length === 0 ? <p className="p-4 text-center text-sm text-kumo-subtle">No rules apply here yet.</p> : null}
            <UnmatchedMarkers list="rules" rows={rows} />
          </Card>
          <Card>
            <SectionHeader title="Try it" sub="Which rules a piece of text would send to the model in this view." />
            <Input className="mt-3 w-full" aria-label="Sample text" value={sample} onChange={(e) => setSample(e.target.value)} />
            <pre className="mt-2 max-h-96 overflow-auto rounded-lg bg-kumo-recessed p-3 font-mono text-xs leading-relaxed whitespace-pre-wrap">
              {rows
                .filter((r) => !r.offBy && ruleApplies(r.entry, sample))
                .map((r) => `- [${r.entry.category}] ${r.entry.instruction}`)
                .join("\n") || "No rules sent."}
            </pre>
          </Card>
        </div>
      }
      detail={
        startedHere ? (
          <NewRule key={startedHere.id} rule={startedHere} onDone={done} />
        ) : current ? (
          <EntryDetail
            key={`${selected}@${scopeKey(view)}`}
            row={current}
            view={view}
            title={current.entry.category}
            pending={pending}
            onClose={close}
          >
            {sameScope(current.entry.scope, view) ? (
              <RuleEditor key={current.entry.id} rule={current.entry} replaces={current.replaces[0]} onDone={done} />
            ) : (
              <InheritedRule
                row={current}
                onOpen={() => {
                  setView(current.entry.scope);
                  select(rowKey(current), current.entry.scope);
                }}
                onOverride={() => setStarted({ ...current.entry, id: newId(), scope: view })}
              />
            )}
          </EntryDetail>
        ) : (
          <EmptyDetail />
        )
      }
    />
  );
}

function NewRule({ rule, onDone }: { rule: Rule; onDone: (ruleId?: string) => void }) {
  const { draft, label } = useStore();
  const isOverride = draft.rules.some((r) => r.ruleId === rule.ruleId && r.id !== rule.id);
  return (
    <Card className="self-start">
      <SectionHeader
        title={isOverride ? `Override “${rule.category}”` : "New rule"}
        sub={<>Saved to {label(rule.scope)}. Changes wait in the draft until someone publishes.</>}
        actions={<ScopeBadge scope={rule.scope} />}
      />
      <RuleEditor rule={rule} isNew onDone={onDone} />
    </Card>
  );
}

function InheritedRule({ row, onOpen, onOverride }: { row: EntryRow<Rule>; onOpen: () => void; onOverride: () => void }) {
  const { draft, view, label } = useStore();
  const rule = row.entry;
  return (
    <>
      {row.offBy ? <p className="mb-3 text-sm text-kumo-subtle">{offText(row.offBy, draft.projects)}, so it isn't sent here.</p> : null}
      <p className="rounded-lg bg-kumo-recessed p-3 text-sm whitespace-pre-wrap">{rule.instruction}</p>
      <p className="mt-3 text-sm text-kumo-subtle">
        Sent to the model: <b className="font-medium text-kumo-default">{SEND_LABEL[rule.send]}</b>
        {rule.send === "contains" ? ` ${rule.terms.join(", ")}` : rule.send === "matches" ? ` /${rule.pattern}/` : ""}
      </p>
      <div className="mt-4 flex flex-wrap gap-2">
        <Button size="sm" icon={<ArrowSquareOutIcon />} onClick={onOpen}>
          Open in {label(rule.scope)}
        </Button>
        <Button size="sm" variant="primary" icon={<PencilSimpleIcon />} onClick={onOverride}>
          Override for {label(view)}
        </Button>
        <EntryStateButton list="rules" row={row} />
      </div>
    </>
  );
}

function RuleEditor({
  rule,
  replaces,
  isNew = false,
  onDone,
}: {
  rule: Rule;
  replaces?: Rule | undefined;
  isNew?: boolean;
  onDone: (ruleId?: string) => void;
}) {
  const { draft, edit, label } = useStore();
  // What this form was opened with, so a save can tell whether someone changed the rule since.
  const [opened, setOpened] = useState(isNew ? null : rule);
  const base = opened && { kind: "rule" as const, value: opened };
  const [form, setForm] = useState(rule);
  const [termsText, setTermsText] = useState(rule.terms.join(", "));
  const [askRename, setAskRename] = useState(false);
  const [askDelete, setAskDelete] = useState(false);
  const [busy, setBusy] = useState(false);
  const cleaned: Rule = {
    ...form,
    category: form.category.trim(),
    instruction: form.instruction.trim(),
    terms: termsText
      .split(",")
      .map((t) => t.trim())
      .filter(Boolean),
  };
  const patternError = form.send === "matches" && !rulePattern(form.pattern);
  const dirty = isNew || JSON.stringify(cleaned) !== JSON.stringify(rule);
  const valid =
    cleaned.category !== "" && cleaned.instruction !== "" && !patternError && (form.send !== "contains" || cleaned.terms.length > 0);
  const overrides = draft.rules.filter((r) => r.ruleId === rule.ruleId && r.id !== rule.id);
  // Overrides above this rule lose what they replace and stay on as rules of their own.
  const standAlone = overrides.filter((r) =>
    layersFor(r.scope)
      .slice(1)
      .some((l) => sameScope(l, rule.scope)),
  );

  // Detached overrides get a review flag when this is published, since what they replaced is gone.
  const saveRule = async (detachOverrides = false) => {
    setBusy(true);
    const value = detachOverrides ? { ...cleaned, ruleId: newId() } : cleaned;
    // A new rule id takes this rule's row out of the list, and this form with it, so it isn't shown until the server has answered.
    const saved = await edit([{ after: { kind: "rule", value }, base }], { hidden: detachOverrides });
    setBusy(false);
    if (!saved) return;
    setOpened(value);
    onDone(value.ruleId);
  };

  const deleteRule = async () => {
    if (await edit([{ ref: ruleRef(rule), after: null, base }])) onDone();
  };

  const onSave = () => {
    if (!isNew && form.category.trim() !== rule.category && overrides.length > 0) setAskRename(true);
    else void saveRule();
  };

  const set = (patch: Partial<Rule>) => setForm((f) => ({ ...f, ...patch }));

  return (
    <>
      {isNew ? null : <p className="text-xs text-kumo-subtle">Changes wait in the draft until someone publishes.</p>}
      <div className="mt-4 flex flex-col gap-4">
        <Input
          label="Rule name"
          placeholder="e.g. Numbers & currency"
          value={form.category}
          onChange={(e) => set({ category: e.target.value })}
        />
        <MarkdownEditor
          label="Instruction"
          placeholder="What the model should do"
          value={form.instruction}
          onChange={(v) => set({ instruction: v })}
        />
        <Radio
          legend="Send to the model"
          appearance="segmented"
          orientation="horizontal"
          value={form.send}
          onValueChange={(v: SendMode) => set({ send: v })}
        >
          <Radio.Item value="always" label="Always" />
          <Radio.Item value="contains" label="When text contains" />
          <Radio.Item value="matches" label="When text matches" />
        </Radio>
        {form.send === "contains" ? (
          <Input
            label="Words or phrases"
            description="Comma-separated. Matching ignores case and needs whole words."
            value={termsText}
            onChange={(e) => setTermsText(e.target.value)}
          />
        ) : null}
        {form.send === "matches" ? (
          <Input
            label="Pattern"
            className="font-mono"
            description="A regular expression. Matching is case-sensitive."
            value={form.pattern}
            onChange={(e) => set({ pattern: e.target.value })}
            {...(patternError ? { error: "This pattern isn't valid." } : {})}
          />
        ) : null}
      </div>
      <div className="mt-5 flex flex-wrap items-center gap-2">
        {!isNew ? (
          <Button
            size="sm"
            variant="secondary-destructive"
            icon={<TrashIcon />}
            onClick={() => (standAlone.length > 0 ? setAskDelete(true) : void deleteRule())}
          >
            {replaces ? "Remove override" : "Delete"}
          </Button>
        ) : null}
        <span className="flex-1" />
        <Button
          size="sm"
          variant="ghost"
          onClick={() => {
            if (isNew) return onDone();
            setOpened(rule);
            setForm(rule);
            setTermsText(rule.terms.join(", "));
          }}
        >
          {isNew ? "Cancel" : "Reset"}
        </Button>
        <Button size="sm" variant="primary" disabled={!dirty || !valid || busy} loading={busy} onClick={onSave}>
          Save to draft
        </Button>
      </div>

      <Dialog.Root open={askRename} onOpenChange={setAskRename}>
        <Dialog className="p-6" size="lg">
          <Dialog.Title className="text-lg font-semibold">Is this still the same rule?</Dialog.Title>
          <Dialog.Description className="mt-2 text-sm text-kumo-subtle">
            “{rule.category}” also has versions in {overrides.map((r) => label(r.scope)).join(", ")}. If it's the same rule with a new name,
            they stay linked. If it's a new rule, they're detached and flagged for review.
          </Dialog.Description>
          <div className="mt-6 flex flex-wrap justify-end gap-2">
            <Button
              variant="secondary"
              onClick={() => {
                setAskRename(false);
                void saveRule(true);
              }}
            >
              It's a new rule
            </Button>
            <Button
              variant="primary"
              onClick={() => {
                setAskRename(false);
                void saveRule();
              }}
            >
              Same rule, renamed
            </Button>
          </div>
        </Dialog>
      </Dialog.Root>

      <Dialog.Root open={askDelete} onOpenChange={setAskDelete}>
        <Dialog className="p-6" size="lg">
          <Dialog.Title className="text-lg font-semibold">Delete “{rule.category}”?</Dialog.Title>
          <Dialog.Description className="mt-2 text-sm text-kumo-subtle">
            Its overrides in {standAlone.map((r) => label(r.scope)).join(", ")} stay as stand-alone rules. Delete them there too if they
            should go.
          </Dialog.Description>
          <div className="mt-6 flex flex-wrap justify-end gap-2">
            <Dialog.Close render={<Button variant="ghost">Cancel</Button>} />
            <Button
              variant="destructive"
              onClick={() => {
                setAskDelete(false);
                void deleteRule();
              }}
            >
              Delete
            </Button>
          </div>
        </Dialog>
      </Dialog.Root>
    </>
  );
}
