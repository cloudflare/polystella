import { Button, InputArea, Tabs } from "@cloudflare/kumo";
import { EyeSlashIcon } from "@phosphor-icons/react";
import { type ReactNode, useState } from "react";
import {
  ALL_LOCALES,
  ALL_SOURCES,
  DEFAULT_SOURCE,
  type Release,
  SHARED,
  entityRef,
  localeVersion,
  releaseLabel,
  sameScope,
  scopeKey,
} from "../../../src/index.js";
import { formatTime, readmeFile } from "../describe";
import { usesLocale } from "../sources";
import { personName, useStore } from "../state";
import { Card, SectionHeader } from "../ui";

/** Just enough Markdown for headings, lists and paragraphs. */
function renderMarkdown(text: string): ReactNode[] {
  const blocks: ReactNode[] = [];
  let items: ReactNode[] = [];
  const endList = (key: number) => {
    if (items.length === 0) return;
    blocks.push(
      <ul key={`list-${key}`} className="ml-5 list-disc">
        {items}
      </ul>,
    );
    items = [];
  };
  text.split("\n").forEach((line, i) => {
    if (line.startsWith("- ")) {
      items.push(<li key={i}>{line.slice(2)}</li>);
      return;
    }
    endList(i);
    if (line.startsWith("# "))
      blocks.push(
        <h3 key={i} className="mt-2 text-lg font-semibold text-kumo-strong">
          {line.slice(2)}
        </h3>,
      );
    else if (line.startsWith("## "))
      blocks.push(
        <h4 key={i} className="mt-3 font-semibold text-kumo-strong">
          {line.slice(3)}
        </h4>,
      );
    else if (line.trim() === "") blocks.push(<div key={i} className="h-2" />);
    else blocks.push(<p key={i}>{line}</p>);
  });
  endList(-1);
  return blocks;
}

export function ForHumans() {
  const { draft, view } = useStore();
  return <ReadmeEditor key={scopeKey(view)} saved={draft.readmes.find((r) => sameScope(r.scope, view))?.body ?? ""} />;
}

function ReadmeEditor({ saved }: { saved: string }) {
  const { server, draft, view, label, save, remove } = useStore();
  const [text, setText] = useState(saved);
  const [mode, setMode] = useState("edit");
  const projectLocale = view.project !== SHARED && view.locale !== ALL_LOCALES;
  const affected = Object.values(draft.projects)
    .filter(
      (s) => (view.project === SHARED || s.id === view.project) && (view.locale === ALL_LOCALES || usesLocale(s, view.source, view.locale)),
    )
    .map((s) => s.id);
  // One publish makes a release on each source at the same moment; list it once.
  const publishes = new Map<string, Release[]>();
  const usesProjectLocale = (r: Release) => {
    const project = draft.projects[r.project];
    // A deleted source is no longer in the project; its releases stay in the history.
    return project !== undefined && (!project.sources.some((s) => s.id === r.source) || usesLocale(project, r.source, view.locale));
  };
  const reached = (r: Release) =>
    affected.includes(r.project) &&
    (view.source === ALL_SOURCES || r.source === view.source) &&
    (view.locale === ALL_LOCALES || usesProjectLocale(r));
  // Oldest first, default source first within a publish: numbers are per source, so server order isn't time order.
  const byTime = (a: Release, b: Release) =>
    a.at.localeCompare(b.at) || Number(b.source === DEFAULT_SOURCE) - Number(a.source === DEFAULT_SOURCE);
  for (const r of server.releases.filter(reached).sort(byTime)) publishes.set(r.at, [...(publishes.get(r.at) ?? []), r]);
  const history = [...publishes.values()].reverse();

  const onSave = () =>
    text.trim() === ""
      ? remove(entityRef({ kind: "readme", value: { scope: view, body: "" } }))
      : save({ kind: "readme", value: { scope: view, body: text } });

  return (
    <div className="grid grid-cols-1 gap-3 lg:grid-cols-[minmax(0,1fr)_18rem]">
      <Card>
        <SectionHeader
          title={`For Humans · ${label(view)}`}
          sub={<span className="font-mono text-xs">{readmeFile(view)}</span>}
          actions={
            <Tabs
              variant="segmented"
              size="sm"
              value={mode}
              onValueChange={setMode}
              tabs={[
                { value: "edit", label: "Edit" },
                { value: "preview", label: "Preview" },
              ]}
            />
          }
        />
        <div className="mt-3">
          {mode === "edit" ? (
            <InputArea
              aria-label="README"
              className="w-full font-mono text-sm"
              rows={16}
              value={text}
              onValueChange={setText}
              placeholder="Background, contacts and review checklists for translators."
            />
          ) : (
            <div className="min-h-64 rounded-lg bg-kumo-recessed p-4 text-sm break-words">
              {text ? renderMarkdown(text) : <span className="text-kumo-subtle">Nothing written yet.</span>}
            </div>
          )}
        </div>
        <div className="mt-3 flex justify-end gap-2">
          <Button size="sm" variant="ghost" disabled={text === saved} onClick={() => setText(saved)}>
            Reset
          </Button>
          <Button size="sm" variant="primary" disabled={text === saved || (text.trim() === "" && saved === "")} onClick={onSave}>
            Save to draft
          </Button>
        </div>
      </Card>
      <div className="flex flex-col gap-3">
        <Card>
          <div className="flex items-center gap-2 font-medium">
            <EyeSlashIcon size={18} className="text-kumo-subtle" />
            Never sent to the model
          </div>
          <p className="mt-1 text-sm text-kumo-subtle">Background and context for translators and reviewers.</p>
        </Card>
        <Card>
          <div className="font-medium">Revision history</div>
          <p className="mt-1 text-xs text-kumo-subtle">
            Releases of the sources this layer reaches, so nobody has to keep it by hand.
            {projectLocale ? ` Numbers are ${view.locale}'s own versions on ${draft.projects[view.project]?.name ?? view.project}.` : ""}
          </p>
          <ul className="mt-3 flex flex-col gap-2 text-sm">
            {history.length === 0 ? <li className="text-kumo-subtle">Nothing published yet.</li> : null}
            {history.map((releases) => {
              const [first] = releases;
              if (!first) return null;
              return (
                <li key={first.at}>
                  {projectLocale && first.locales.includes(view.locale) ? (
                    <b className="font-semibold tabular-nums">
                      v{localeVersion(server.releases, first.project, first.source, view.locale, first.number)} ·{" "}
                    </b>
                  ) : null}
                  <span className="text-kumo-subtle tabular-nums">{formatTime(first.at)}</span> · {first.note || "No note"}
                  <span className="block text-xs text-kumo-subtle">
                    {personName(server, first.by)} · {releases.map((r) => releaseLabel(draft, r)).join(", ")}
                  </span>
                </li>
              );
            })}
          </ul>
        </Card>
      </div>
    </div>
  );
}
