import { Badge, Button, Dialog, Empty, Input, Radio } from "@cloudflare/kumo";
import { ArrowSquareOutIcon, PencilSimpleIcon, PlusIcon, TrashIcon } from "@phosphor-icons/react";
import { useState } from "react";
import {
  type EffectiveRule,
  type Rule,
  SHARED,
  type SendMode,
  effectiveRules,
  entityRef,
  layersFor,
  rulePattern,
  sameScope,
} from "../../../src/index.js";
import { MarkdownEditor } from "../MarkdownEditor";
import { offText, refHere } from "../describe";
import { newId, useStore } from "../state";
import { Card, EntryStateButton, ReviewNote, ScopeBadge, SectionHeader, UnmatchedMarkers } from "../ui";

const SEND_LABEL: Record<SendMode, string> = { always: "Always", contains: "When text contains", matches: "When text matches" };

const escapeRegExp = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function ruleApplies(r: Rule, text: string): boolean {
  if (r.send === "always") return true;
  if (r.send === "contains")
    return r.terms.some((t) => t && new RegExp(`(^|[^\\p{L}\\p{N}])${escapeRegExp(t)}($|[^\\p{L}\\p{N}])`, "iu").test(text));
  return rulePattern(r.pattern)?.test(text) ?? false;
}

const ruleRef = (rule: Rule): string => entityRef({ kind: "rule", value: rule });

type Selection = { id: string } | { draft: Rule };

export function Rules() {
  const { server, draft, view, label } = useStore();
  const list = effectiveRules(draft.rules, view, draft.projects, draft.markers, { includeOff: true });
  const [selection, setSelection] = useState<Selection | null>(null);
  const [sample, setSample] = useState("Upgrade to the Business plan before 14:30 on the settings page.");

  const selectedId = selection && "id" in selection ? selection.id : undefined;
  // A new rule or override belongs to the view it was started in; switching view drops it.
  const draftRule = selection && "draft" in selection && sameScope(selection.draft.scope, view) ? selection.draft : undefined;
  const current = draftRule ? undefined : (list.find((e) => e.rule.id === selectedId) ?? list[0]);
  const unpublished = new Set(server.drafts.map((c) => c.ref));
  const flagged = new Set(server.reviews.map((r) => r.ref));
  const projectOff = view.project !== SHARED && draft.projects[view.project]?.useShared.rules === false;
  const rowOf = (e: EffectiveRule) => ({ entry: e.rule, markers: e.markers, offBy: e.offBy });

  const startNew = () =>
    setSelection({
      draft: { id: newId(), ruleId: newId(), scope: view, category: "", instruction: "", send: "always", terms: [], pattern: "" },
    });

  return (
    <div className="grid grid-cols-1 gap-3 lg:grid-cols-[minmax(0,1fr)_minmax(0,1.15fr)]">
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
          {projectOff ? (
            <p className="mt-2 text-xs text-kumo-warning">This project switched off shared rules. Turn one on here to use it anyway.</p>
          ) : null}
          <ul className="mt-3 flex flex-col gap-1">
            {list.map((e) => {
              const { rule, replaces, offBy } = e;
              const own = sameScope(rule.scope, view);
              const active = !draftRule && current?.rule.id === rule.id;
              const here = refHere("rule", rowOf(e), view);
              return (
                <li key={rule.id}>
                  <button
                    type="button"
                    onClick={() => setSelection({ id: rule.id })}
                    className={`w-full cursor-pointer rounded-lg px-3 py-2 text-left ${active ? "bg-kumo-tint ring ring-kumo-line" : "hover:bg-kumo-tint"}`}
                  >
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className={`font-medium ${offBy ? "text-kumo-subtle line-through" : ""}`}>{rule.category}</span>
                      {!own ? <ScopeBadge scope={rule.scope} /> : null}
                      {replaces[0] ? <span className="text-xs text-kumo-subtle">replaces {label(replaces[0].scope)}</span> : null}
                      {unpublished.has(ruleRef(rule)) || (here !== undefined && !own && unpublished.has(here)) ? (
                        <Badge variant="warning">Unpublished</Badge>
                      ) : null}
                      {offBy ? <Badge variant="neutral">{offText(offBy, draft.projects)}</Badge> : null}
                      {here !== undefined && flagged.has(here) ? <Badge variant="orange">Needs review</Badge> : null}
                      <span className="flex-1" />
                      <span className="text-xs text-kumo-subtle">{SEND_LABEL[rule.send]}</span>
                    </div>
                    <p className="mt-0.5 truncate text-sm text-kumo-subtle">
                      {rule.instruction
                        .replace(/^\s*- /gm, "")
                        .replace(/\*\*(\S[^*]*?)\*\*/g, "$1")
                        .replace(/`/g, "")}
                    </p>
                  </button>
                </li>
              );
            })}
          </ul>
          <UnmatchedMarkers list="rules" rows={list} />
        </Card>
        <Card>
          <SectionHeader title="Try it" sub="Which rules a piece of text would send to the model in this view." />
          <Input className="mt-3 w-full" aria-label="Sample text" value={sample} onChange={(e) => setSample(e.target.value)} />
          <pre className="mt-2 max-h-96 overflow-auto rounded-lg bg-kumo-recessed p-3 font-mono text-xs leading-relaxed whitespace-pre-wrap">
            {list
              .filter((e) => !e.offBy && ruleApplies(e.rule, sample))
              .map((e) => `- [${e.rule.category}] ${e.rule.instruction}`)
              .join("\n") || "No rules sent."}
          </pre>
        </Card>
      </div>

      {draftRule ? (
        <RuleEditor key={draftRule.id} rule={draftRule} isNew onDone={(id) => setSelection(id ? { id } : null)} />
      ) : current ? (
        sameScope(current.rule.scope, view) ? (
          <RuleEditor
            key={current.rule.id}
            rule={current.rule}
            replaces={current.replaces[0]}
            onDone={(id) => setSelection(id ? { id } : null)}
          />
        ) : (
          <InheritedRule
            rule={current.rule}
            row={rowOf(current)}
            onOpen={() => setSelection({ id: current.rule.id })}
            onOverride={() => setSelection({ draft: { ...current.rule, id: newId(), scope: view } })}
          />
        )
      ) : (
        <Card>
          <Empty title="No rules here yet" description="Add a rule, or pick another project or locale." />
        </Card>
      )}
    </div>
  );
}

function InheritedRule({
  rule,
  row,
  onOpen,
  onOverride,
}: {
  rule: Rule;
  row: Parameters<typeof EntryStateButton>[0]["row"];
  onOpen: () => void;
  onOverride: () => void;
}) {
  const { draft, view, setView, label } = useStore();
  return (
    <Card className="self-start">
      <SectionHeader
        title={rule.category}
        sub={<>Comes from {label(rule.scope)}. Read-only here.</>}
        actions={<ScopeBadge scope={rule.scope} />}
      />
      {row.offBy ? <p className="mt-3 text-sm text-kumo-subtle">{offText(row.offBy, draft.projects)}, so it isn't sent here.</p> : null}
      <ReviewNote flagRef={refHere("rule", row, view)} />
      <p className="mt-4 rounded-lg bg-kumo-recessed p-3 text-sm whitespace-pre-wrap">{rule.instruction}</p>
      <p className="mt-3 text-sm text-kumo-subtle">
        Sent to the model: <b className="font-medium text-kumo-default">{SEND_LABEL[rule.send]}</b>
        {rule.send === "contains" ? ` ${rule.terms.join(", ")}` : rule.send === "matches" ? ` /${rule.pattern}/` : ""}
      </p>
      <div className="mt-4 flex flex-wrap gap-2">
        <Button
          size="sm"
          icon={<ArrowSquareOutIcon />}
          onClick={() => {
            setView(rule.scope);
            onOpen();
          }}
        >
          Open in {label(rule.scope)}
        </Button>
        <Button size="sm" variant="primary" icon={<PencilSimpleIcon />} onClick={onOverride}>
          Override for {label(view)}
        </Button>
        <EntryStateButton list="rules" row={row} />
      </div>
    </Card>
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
  onDone: (id?: string) => void;
}) {
  const { draft, view, save, remove, label } = useStore();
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
  const isOverride = isNew && overrides.length > 0;
  // Overrides above this rule lose what they replace and stay on as rules of their own.
  const standAlone = overrides.filter((r) =>
    layersFor(r.scope)
      .slice(1)
      .some((l) => sameScope(l, rule.scope)),
  );

  // Detached overrides get a review flag when this is published, since what they replaced is gone.
  const saveRule = async (detachOverrides = false) => {
    setBusy(true);
    const saved = await save({ kind: "rule", value: detachOverrides ? { ...cleaned, ruleId: newId() } : cleaned });
    setBusy(false);
    if (saved) onDone(form.id);
  };

  const deleteRule = async () => {
    if (await remove(ruleRef(rule))) onDone();
  };

  const onSave = () => {
    if (!isNew && form.category.trim() !== rule.category && overrides.length > 0) setAskRename(true);
    else void saveRule();
  };

  const set = (patch: Partial<Rule>) => setForm((f) => ({ ...f, ...patch }));

  return (
    <Card className="self-start">
      <SectionHeader
        title={isOverride ? `Override “${rule.category}”` : isNew ? "New rule" : rule.category}
        sub={<>Saved to {label(form.scope)}. Changes wait in the draft until someone publishes.</>}
        actions={<ScopeBadge scope={form.scope} />}
      />
      {isNew ? null : <ReviewNote flagRef={refHere("rule", { entry: rule, markers: [] }, view)} />}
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
        {replaces ? (
          <div className="rounded-lg bg-kumo-recessed p-3 text-sm">
            <div className="mb-1 flex items-center gap-1.5 text-xs text-kumo-subtle">
              Replaces this version from <ScopeBadge scope={replaces.scope} />
            </div>
            {replaces.instruction}
          </div>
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
    </Card>
  );
}
