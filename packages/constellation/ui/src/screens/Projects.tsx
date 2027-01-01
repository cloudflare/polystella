import { Badge, Banner, Button, Checkbox, ClipboardText, Dialog, Input, InputArea, Select, Switch, Table, Tabs } from "@cloudflare/kumo";
import { LinkIcon, PencilSimpleIcon, PlusIcon, TrashIcon, UserMinusIcon, WarningIcon, XIcon } from "@phosphor-icons/react";
import { Fragment, useEffect, useRef, useState } from "react";
import {
  ALL_LOCALES,
  ALL_SOURCES,
  type AccountGrant,
  CONTENT_FORMATS,
  type ContentSource,
  type Credential,
  DEFAULT_SOURCE,
  MESSAGE_SYNTAXES,
  PERMISSIONS,
  type Permission,
  type PublishGrant,
  SHARED,
  type Scope,
  type ServiceAccount,
  type Project,
  accountGrantProblem,
  allLocales,
  applyChanges,
  canDeliver,
  hasFrontMatter,
  isDeletedProject,
  latestRelease,
  localeVersion,
  scopeKey,
  sourceLabel,
  sourceLocales,
  toWorkspace,
} from "../../../src/index.js";
import type { ConstellationOverview } from "../../../src/server/index.js";
import { ID, canonicalLocale } from "../../../src/server/parse.js";
import { FORMAT_LABEL, SYNTAX_LABEL, contentSummary, databaseText, formatTime, grantLabel, sourceLocalesText } from "../describe";
import type { LayerGlossary } from "../../../src/server/overview.js";
import { useOpenedForm } from "../opened-form";
import {
  type SourceForm,
  type SourceFormErrors,
  changesLanguage,
  sourceForm,
  sourceFromForm,
  sourceLocaleEffects,
  takesFields,
} from "../source-settings";
import {
  bundleReaders,
  credentialStatus,
  draftsIn,
  deadGrant,
  expiryOf,
  grantSources,
  readTokenAccount,
  sourceIdError,
  trimSources,
} from "../sources";
import { useSaveProject } from "../RemovalImpact";
import { personName, useStore } from "../state";
import { releaseLanguages } from "../summary";
import { Avatar, Card, ExportMenu, LISTS, LinkDialog, SectionHeader, type SignInLink, plural } from "../ui";

/** Canonical tags (de-de becomes de-DE), as the server stores them, and the first one that isn't a tag. */
function parseLocales(text: string): { locales: string[]; localeError: string | undefined } {
  const tags = text.split(/[\s,]+/).filter(Boolean);
  const bad = tags.find((t) => !canonicalLocale(t));
  return {
    locales: [...new Set(tags.map((t) => canonicalLocale(t) ?? t))],
    localeError: bad ? `“${bad}” isn't a locale tag like de-DE.` : undefined,
  };
}

/** The canonical source locale, or the reason there isn't one: it's required. */
function parseSourceLocale(text: string): { sourceLocale: string | null; sourceError: string | undefined } {
  const sourceLocale = canonicalLocale(text.trim());
  if (sourceLocale) return { sourceLocale, sourceError: undefined };
  return { sourceLocale: null, sourceError: text.trim() === "" ? "Required." : `“${text.trim()}” isn't a locale tag like en-US.` };
}

const SOURCE_LOCALE_HELP = "The locale the content is written in; picks its inflection rules.";

export function Projects() {
  const { server, draft } = useStore();
  const projects = Object.values(draft.projects);
  const [chosen, setChosen] = useState<string | null>(null);
  // Starts open with no projects, so the form outlives the first project appearing in the draft before the save answers.
  const [adding, setAdding] = useState(projects.length === 0);
  const project = (chosen ? draft.projects[chosen] : undefined) ?? projects[0];

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center gap-2">
        {project ? (
          <Tabs
            variant="segmented"
            size="sm"
            value={project.id}
            onValueChange={(v) => {
              setChosen(v);
              setAdding(false);
            }}
            tabs={projects.map((s) => ({ value: s.id, label: s.name }))}
          />
        ) : null}
        <Button size="sm" variant="ghost" icon={<PlusIcon />} disabled={adding || !project} onClick={() => setAdding(true)}>
          Add project
        </Button>
      </div>

      {adding || !project ? (
        <AddProject
          canCancel={project !== undefined}
          onDone={(id) => {
            setAdding(false);
            if (id) setChosen(id);
          }}
        />
      ) : (
        // One key for the group resets every card's local state when another project is picked.
        <Fragment key={project.id}>
          <div className="grid grid-cols-1 gap-3 lg:grid-cols-2">
            <ProjectSettings project={project} />
            <Delivery project={project} />
          </div>
          <Sources project={project} />
          <Releases project={project} />
        </Fragment>
      )}

      {server.me.admin ? <People /> : null}
      {server.me.admin ? <ServiceAccounts /> : null}
      {server.database ? (
        <p className="px-1 text-xs text-kumo-subtle">
          Database: {databaseText(server.database)}.
          {server.database.maxBytes === null ? " No maximum is set, so there is no warning before it is full." : null}
        </p>
      ) : null}
    </div>
  );
}

function AddProject({ canCancel, onDone }: { canCancel: boolean; onDone: (id?: string) => void }) {
  const { server, draft, save } = useStore();
  const [id, setId] = useState("");
  const [name, setName] = useState("");
  const [localesText, setLocalesText] = useState("");
  const [sourceText, setSourceText] = useState("");
  const [busy, setBusy] = useState(false);
  const { locales, localeError } = parseLocales(localesText);
  const { sourceLocale, sourceError } = parseSourceLocale(sourceText);
  const idError =
    id === ""
      ? undefined
      : !ID.test(id)
        ? "Use up to 100 letters, digits, - and _."
        : id === SHARED
          ? `“${SHARED}” is reserved for the shared layers.`
          : draft.projects[id]
            ? "A project with this id already exists."
            : isDeletedProject(id, server.retiredSources)
              ? "A deleted project used this id, so it can't be used again."
              : undefined;
  const valid = id !== "" && !idError && name.trim() !== "" && locales.length > 0 && !localeError && sourceLocale !== null;

  return (
    <Card>
      <SectionHeader
        title={canCancel ? "Add a project" : "Add your first project"}
        sub="Each project starts with a default source, which gets one glossary bundle with every locale the project lists. The project joins the draft and gets its first release when you publish."
      />
      <div className="mt-4 grid items-start gap-3 sm:grid-cols-2">
        <Input
          label="Project id"
          description="Part of the bundle URL, e.g. blog. Can't change later."
          placeholder="blog"
          value={id}
          onChange={(e) => setId(e.target.value.trim())}
          {...(idError ? { error: idError } : {})}
        />
        <Input label="Name" placeholder="Blog" value={name} onChange={(e) => setName(e.target.value)} />
        <Input
          label="Source locale"
          description={SOURCE_LOCALE_HELP}
          placeholder="en-US"
          value={sourceText}
          onChange={(e) => setSourceText(e.target.value)}
          {...(sourceText !== "" && sourceError ? { error: sourceError } : {})}
        />
        <Input
          label="Locales"
          description="Comma-separated locale tags, e.g. de-DE, ja-JP."
          placeholder="de-DE, ja-JP"
          value={localesText}
          onChange={(e) => setLocalesText(e.target.value)}
          {...(localeError ? { error: localeError } : {})}
        />
      </div>
      <div className="mt-4 flex justify-end gap-2">
        {canCancel ? (
          <Button size="sm" variant="ghost" onClick={() => onDone()}>
            Cancel
          </Button>
        ) : null}
        <Button
          size="sm"
          variant="primary"
          disabled={!valid || busy}
          loading={busy}
          onClick={async () => {
            setBusy(true);
            const saved = await save({
              kind: "project",
              value: {
                id,
                name: name.trim(),
                locales,
                ...(sourceLocale ? { sourceLocale } : {}),
                useShared: { rules: true, dnt: true, terms: true },
                sources: [{ id: DEFAULT_SOURCE, name: "Default" }],
              },
            });
            setBusy(false);
            if (saved) onDone(id);
          }}
        >
          Add to draft
        </Button>
      </div>
    </Card>
  );
}

// The server refuses any project edit until the project has a source locale, so other settings wait for it.
const SET_SOURCE_LOCALE_FIRST = "Set and save the project's source locale first. Other project changes are refused until then.";

function ProjectSettings({ project }: { project: Project }) {
  const { server, save, setView, setTab } = useStore();
  const { saveProject, dialog } = useSaveProject(project.id);
  const [name, setName] = useState(project.name);
  const [localesText, setLocalesText] = useState(project.locales.join(", "));
  const [sourceText, setSourceText] = useState(project.sourceLocale ?? "");
  // The fields this form was opened with. The rest of the project has switches and forms of its own.
  const [opened, setOpened] = useState(project);
  const { locales, localeError } = parseLocales(localesText);
  const { sourceLocale, sourceError } = parseSourceLocale(sourceText);
  const dropped = localeError ? [] : project.locales.filter((l) => !locales.includes(l));
  const deleting = dropped.filter((l) => server.workspace.projects[project.id]?.locales.includes(l));
  const emptied = trimSources(project.sources, locales).filter((src) => src.locales?.length === 0);
  const dirty =
    name.trim() !== project.name || locales.join() !== project.locales.join() || sourceLocale !== (project.sourceLocale ?? null);
  const allShared = LISTS.every((l) => !project.useShared[l.kind]);
  const needsSourceLocale = !project.sourceLocale;
  const exampleLocale = project.locales[0] ?? ALL_LOCALES;

  const editLayer = (scope: Scope) => {
    setView(scope);
    setTab("rules");
  };

  const layers: { n: number; scope: Scope; title: string; sub: string; own: boolean }[] = [
    {
      n: 1,
      scope: { project: project.id, source: ALL_SOURCES, locale: exampleLocale },
      title: `${project.name} · per locale`,
      sub: "Changes for one locale on this project only",
      own: true,
    },
    {
      n: 2,
      scope: { project: project.id, source: ALL_SOURCES, locale: ALL_LOCALES },
      title: `${project.name} · all locales`,
      sub: "Changes for every locale on this project",
      own: true,
    },
    {
      n: 3,
      scope: { project: SHARED, source: ALL_SOURCES, locale: exampleLocale },
      title: "Shared · per locale",
      sub: "Each locale's rules, terms and Do not translate changes",
      own: false,
    },
    {
      n: 4,
      scope: { project: SHARED, source: ALL_SOURCES, locale: ALL_LOCALES },
      title: "Global",
      sub: "Shared by every project and locale",
      own: false,
    },
  ];

  return (
    <Card>
      <SectionHeader
        title={project.name}
        sub={`${project.locales.length} locale${project.locales.length === 1 ? "" : "s"} · bundle id ${project.id}`}
        actions={server.workspace.projects[project.id] ? null : <Badge variant="warning">Not published yet</Badge>}
      />
      <div className="mt-4 grid items-start gap-3 sm:grid-cols-[1fr_1fr_2fr]">
        <Input size="sm" label="Name" value={name} onChange={(e) => setName(e.target.value)} />
        <Input
          size="sm"
          label="Source locale"
          description={SOURCE_LOCALE_HELP}
          placeholder="en-US"
          value={sourceText}
          onChange={(e) => setSourceText(e.target.value)}
          {...(sourceError ? { error: sourceError } : {})}
        />
        <Input
          size="sm"
          label="Locales"
          value={localesText}
          onChange={(e) => setLocalesText(e.target.value)}
          {...(localeError ? { error: localeError } : {})}
        />
      </div>
      {deleting.length > 0 ? (
        <p className="mt-2 text-xs text-kumo-warning">
          Publishing this deletes {project.name}'s entries for {deleting.join(", ")} in every source. Saving shows everything it removes
          first.
        </p>
      ) : null}
      {emptied.length > 0 ? (
        <p className="mt-2 text-xs text-kumo-danger">
          {emptied.map((src) => src.name).join(", ")} would have no locales left. Give {emptied.length === 1 ? "it" : "them"} another locale
          under Content sources first.
        </p>
      ) : null}
      <div className="mt-2 flex justify-end gap-2">
        <Button
          size="xs"
          variant="ghost"
          disabled={!dirty}
          onClick={() => {
            setOpened(project);
            setName(project.name);
            setLocalesText(project.locales.join(", "));
            setSourceText(project.sourceLocale ?? "");
          }}
        >
          Reset
        </Button>
        <Button
          size="xs"
          variant="primary"
          disabled={!dirty || name.trim() === "" || Boolean(localeError) || sourceLocale === null || emptied.length > 0}
          onClick={async () => {
            if (!sourceLocale) return;
            const next = { ...project, name: name.trim(), locales, sourceLocale, sources: trimSources(project.sources, locales) };
            const seen = { ...project, name: opened.name, locales: opened.locales, sourceLocale: opened.sourceLocale };
            if (await saveProject(next, seen)) setOpened(next);
          }}
        >
          Save to draft
        </Button>
      </div>
      <p className="mt-3 mb-2 text-sm font-medium">
        What {project.name}'s glossary is made of <span className="font-normal text-kumo-subtle">· higher wins</span>
      </p>
      <ol className="flex flex-col gap-1.5">
        {layers.map((l) => (
          <li
            key={l.n}
            className={`flex items-center gap-2.5 rounded-lg px-3 py-2 text-sm ${l.own ? "bg-kumo-badge-teal/10" : "bg-kumo-tint ring ring-kumo-hairline"} ${!l.own && allShared ? "opacity-40" : ""}`}
          >
            <span className="grid size-5 shrink-0 place-items-center rounded-full bg-kumo-base text-xs font-semibold ring ring-kumo-line">
              {l.n}
            </span>
            <span className="min-w-0 flex-1">
              <span className="font-medium">{l.title}</span>
              <span className="block text-xs text-kumo-subtle">{l.sub}</span>
            </span>
            <Button size="xs" variant="ghost" icon={<PencilSimpleIcon />} onClick={() => editLayer(l.scope)}>
              Edit
            </Button>
          </li>
        ))}
      </ol>
      <p className="mt-4 mb-1 text-sm font-medium">
        Use shared <span className="font-normal text-kumo-subtle">· off means {project.name} starts empty for that list</span>
      </p>
      {needsSourceLocale ? <Banner className="mb-1" size="sm" variant="alert" description={SET_SOURCE_LOCALE_FIRST} /> : null}
      <div className="flex flex-col">
        {LISTS.map((l) => (
          <div key={l.kind} className="flex items-center gap-2 py-1.5 text-sm">
            <span className="flex-1">{l.label}</span>
            {!project.useShared[l.kind] ? <Badge variant="warning">Only {project.name}'s own</Badge> : null}
            <Switch
              size="sm"
              aria-label={`Use shared ${l.label}`}
              disabled={needsSourceLocale}
              checked={project.useShared[l.kind]}
              onCheckedChange={() =>
                save({ kind: "project", value: { ...project, useShared: { ...project.useShared, [l.kind]: !project.useShared[l.kind] } } })
              }
            />
          </div>
        ))}
      </div>
      {allShared ? (
        <Banner
          className="mt-2"
          size="sm"
          variant="alert"
          icon={<WarningIcon />}
          description={`${project.name} uses nothing shared. Only its own layers reach the model.`}
        />
      ) : null}
      <div className="mt-3 flex items-center gap-2 border-t border-kumo-hairline pt-2">
        <p className="flex-1 text-xs text-kumo-subtle">Everything in this card goes into the next release.</p>
        <Button size="xs" variant="ghost" icon={<TrashIcon />} onClick={() => void saveProject(null)}>
          Delete project
        </Button>
      </div>
      {dialog}
    </Card>
  );
}

function Delivery({ project }: { project: Project }) {
  const { server } = useStore();
  const published = server.workspace.projects[project.id];

  if (!published) {
    return (
      <Card>
        <SectionHeader title="How it connects" sub="These settings apply right away. They aren't part of a release." />
        <p className="mt-4 text-sm text-kumo-subtle">Publish {project.name} first. Its bundle URLs are ready once it has a release.</p>
      </Card>
    );
  }

  return (
    <Card>
      <SectionHeader title="How it connects" sub="These settings apply right away. They aren't part of a release." />
      {published.sources.map((source) => (
        <SourceDelivery
          key={source.id}
          project={published}
          source={source}
          canDeliver={canDeliver(server.me.grants, project.id, source.id, server.retiredSources)}
        />
      ))}
      <p className="mt-2 text-xs text-kumo-subtle">
        Each source has its own bundle URL, release numbers, pin and read tokens, and each language counts its own changes, so editing one
        language doesn't re-translate the others.
      </p>
    </Card>
  );
}

const FIRST_KEY = "First key";

/** A service account key, shown once right after it's made. */
type ShownKey = { name: string; key: string };

function KeyOnce({ shown, onClose }: { shown: ShownKey | null; onClose: () => void }) {
  if (!shown) return null;
  return (
    <div className="mt-4 flex flex-col gap-2 rounded-lg bg-kumo-warning-tint p-3">
      <p className="text-sm font-medium text-kumo-warning">Copy {shown.name}'s new key now. It isn't shown again.</p>
      <ClipboardText size="sm" text={shown.key} />
      <p className="text-xs text-kumo-subtle">Callers send it in this header:</p>
      <ClipboardText size="sm" text={`Authorization: Bearer ${shown.key}`} />
      <Button className="self-end" size="xs" variant="ghost" icon={<XIcon />} onClick={onClose}>
        I've saved it
      </Button>
    </div>
  );
}

/** One content source's release, pin, bundle URL, read access and last fetch. */
function SourceDelivery({ project, source, canDeliver }: { project: Project; source: ContentSource; canDeliver: boolean }) {
  const { server, act, post } = useStore();
  const [shown, setShown] = useState<ShownKey | null>(null);
  const [busy, setBusy] = useState(false);
  const delivery = server.sourceDelivery.find((d) => d.project === project.id && d.source === source.id);
  const pin = delivery?.pin ?? null;
  const releases = server.releases.filter((r) => r.project === project.id && r.source === source.id);
  const latest = latestRelease(server.releases, project.id, source.id);
  const serving = pin ?? latest;
  const newer = pin === null ? [] : releases.filter((r) => r.number > pin);
  const url = `${location.origin}/api/v1/glossaries/${project.id}/${source.id}`;
  const label = sourceLabel(project, source.id);
  const setPin = (release: number | null) => void act(`/api/projects/${project.id}/pin`, { source: source.id, release });
  const readers = bundleReaders(server.serviceAccounts, project.id, source.id, server.retiredSources);

  const createReadToken = async () => {
    const account = readTokenAccount(project, source.id);
    setBusy(true);
    const answer = await post<{ key: { secret: string } }>("/api/service-accounts", { ...account, key: { name: FIRST_KEY } });
    setBusy(false);
    if (answer) setShown({ name: account.name, key: answer.key.secret });
  };

  return (
    <section
      aria-label={`${source.name} delivery`}
      className="mt-4 border-t border-kumo-hairline pt-3 first-of-type:border-t-0 first-of-type:pt-0"
    >
      {project.sources.length > 1 ? <p className="mb-2 font-semibold">{source.name}</p> : null}
      <p className="mb-1.5 text-sm font-medium">Release</p>
      <div className="flex flex-wrap items-center gap-2">
        <fieldset disabled={!canDeliver} className="disabled:opacity-60">
          <Tabs
            variant="segmented"
            size="sm"
            value={pin === null ? "latest" : "pinned"}
            onValueChange={(v) => canDeliver && latest > 0 && setPin(v === "latest" ? null : latest)}
            tabs={[
              { value: "latest", label: `Latest (${latest})` },
              { value: "pinned", label: "Pinned" },
            ]}
          />
        </fieldset>
        {pin !== null ? (
          <Select
            aria-label={`Pinned release of ${source.name}`}
            size="sm"
            className="w-24"
            disabled={!canDeliver}
            items={Object.fromEntries(releases.map((r) => [String(r.number), String(r.number)]))}
            value={String(pin)}
            onValueChange={(v) => v && setPin(Number(v))}
          />
        ) : null}
      </div>
      {pin !== null ? (
        <p className="mt-2 rounded-lg bg-kumo-warning-tint px-3 py-2 text-sm text-kumo-warning">
          {newer.length > 0
            ? `${newer.length} newer release${newer.length === 1 ? "" : "s"} (${newer.map((r) => r.number).join(", ")}) won't reach ${label} until you move the pin.`
            : `Releases after ${pin} won't reach ${label} until you change this.`}
        </p>
      ) : null}
      {latest === 0 ? (
        <p className="mt-2 text-sm text-kumo-warning">
          No release yet, so this URL answers 404. Publish a change that reaches this source (a README edit counts).
        </p>
      ) : null}
      <p className="mt-4 mb-1.5 text-sm font-medium">
        Bundle URL{" "}
        <span className="font-normal text-kumo-subtle">
          · every locale in one request, serves the {pin === null ? "latest" : "pinned"} release
        </span>
      </p>
      <ClipboardText size="sm" text={url} />
      <p className="mt-1 text-xs text-kumo-subtle">
        Add <code>@12</code> before <code>.json</code> for an exact release.
      </p>
      <KeyOnce shown={shown} onClose={() => setShown(null)} />
      <p className="mt-3 mb-1.5 text-sm font-medium">Fetch from a build</p>
      <pre className="overflow-x-auto rounded-lg bg-kumo-recessed p-3 font-mono text-xs leading-relaxed">{`curl -H "Authorization: Bearer $CONSTELLATION_KEY" \\
  ${url}`}</pre>
      <dl className="mt-3 grid grid-cols-[auto_1fr] gap-x-4 gap-y-1.5 text-sm">
        <dt className="text-kumo-subtle">Read access</dt>
        <dd className="flex flex-wrap items-center gap-1.5">
          {readers.length === 0 ? <span className="text-kumo-warning">No service account yet, builds can't fetch</span> : null}
          {readers.map((a) => (
            <Badge key={a.id} variant="neutral">
              {a.name}
            </Badge>
          ))}
          {server.me.admin ? (
            // Stays off while the new key shows, so a double click slower than the request still makes one key.
            <Button
              size="xs"
              variant="ghost"
              icon={<PlusIcon />}
              disabled={busy || shown !== null}
              loading={busy}
              onClick={() => void createReadToken()}
            >
              Create read token
            </Button>
          ) : (
            <span className="text-xs text-kumo-subtle">Admins create read tokens.</span>
          )}
        </dd>
        <dt className="text-kumo-subtle">Last fetched</dt>
        <dd>{delivery?.fetchedAt ? `${formatTime(delivery.fetchedAt)}, release ${delivery.fetchedRelease ?? "?"}` : "Never"}</dd>
        <dt className="text-kumo-subtle">Locale versions</dt>
        <dd className="flex flex-wrap gap-1">
          {sourceLocales(project, source.id).map((l) => (
            <Badge key={l} variant="neutral">
              {l} v{localeVersion(server.releases, project.id, source.id, l, serving)}
            </Badge>
          ))}
        </dd>
      </dl>
    </section>
  );
}

/** Every project locale, or a chosen subset. `value` undefined means all, including locales added later. */
function SourceLocales({
  label,
  projectLocales,
  value,
  onChange,
}: {
  label: string;
  projectLocales: string[];
  value: string[] | undefined;
  onChange: (value: string[] | undefined) => void;
}) {
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-sm">
      <Checkbox
        label="All project locales"
        aria-label={`${label}: all project locales`}
        checked={value === undefined}
        onCheckedChange={(on) => onChange(on ? undefined : [...projectLocales])}
      />
      {value !== undefined
        ? projectLocales.map((l) => (
            <Checkbox
              key={l}
              label={l}
              aria-label={`${label}: ${l}`}
              checked={value.includes(l)}
              disabled={value.length === 1 && value.includes(l)}
              onCheckedChange={(on) => onChange(projectLocales.filter((p) => (p === l ? on : value.includes(p))))}
            />
          ))
        : null}
    </div>
  );
}

function Sources({ project }: { project: Project }) {
  const { server } = useStore();
  const [id, setId] = useState("");
  const [name, setName] = useState("");
  const [locales, setLocales] = useState<string[] | undefined>(undefined);
  const [deleting, setDeleting] = useState<ContentSource | null>(null);
  const retired = server.retiredSources.filter((r) => r.project === project.id).map((r) => r.source);
  const published = server.workspace.projects[project.id]?.sources ?? [];
  const idError = sourceIdError(id, project, retired);
  const { saveProject, dialog } = useSaveProject(project.id);
  const saveSources = (sources: ContentSource[]) => saveProject({ ...project, sources });
  const needsSourceLocale = !project.sourceLocale;

  return (
    <Card>
      <SectionHeader
        title="Content sources"
        sub={`Each source can add rules on top of ${project.name}'s: its own for one locale beat its own for all locales, which beat ${project.name}'s. Each source publishes its own bundle.`}
      />
      {needsSourceLocale ? <Banner className="mt-3" size="sm" variant="alert" description={SET_SOURCE_LOCALE_FIRST} /> : null}
      <fieldset disabled={needsSourceLocale} className="contents">
        <ul className="mt-3 flex flex-col divide-y divide-kumo-hairline">
          {project.sources.map((source) => (
            <SourceRow
              key={source.id}
              source={source}
              project={project}
              unpublished={!published.some((s) => s.id === source.id)}
              // The rest of the project as it's on screen, so an earlier save of one's own never counts as someone else's.
              onSave={(next, opened) => {
                const withRow = (row: ContentSource) => ({
                  ...project,
                  sources: project.sources.map((s) => (s.id === source.id ? row : s)),
                });
                return saveProject(withRow(next), withRow(opened));
              }}
              // A published source shows what deleting it removes instead.
              onDelete={() =>
                published.some((s) => s.id === source.id)
                  ? void saveSources(project.sources.filter((s) => s.id !== source.id))
                  : setDeleting(source)
              }
            />
          ))}
        </ul>
        <div className="mt-3 flex flex-col gap-2 border-t border-kumo-hairline pt-3">
          <div className="grid gap-3 sm:grid-cols-2">
            <Input
              size="sm"
              label="New source id"
              description="Permanent, e.g. mobile. Can't change later."
              placeholder="mobile"
              value={id}
              onChange={(e) => setId(e.target.value.trim())}
              {...(idError ? { error: idError } : {})}
            />
            <Input size="sm" label="Name" placeholder="Mobile app" value={name} onChange={(e) => setName(e.target.value)} />
          </div>
          <SourceLocales label="New source" projectLocales={project.locales} value={locales} onChange={setLocales} />
          <div className="flex items-center gap-2">
            {retired.length > 0 ? (
              <span className="text-xs text-kumo-subtle">Deleted ids, which can't be used again: {retired.join(", ")}</span>
            ) : null}
            <span className="flex-1" />
            <Button
              size="xs"
              variant="primary"
              icon={<PlusIcon />}
              disabled={id === "" || Boolean(idError) || name.trim() === ""}
              onClick={async () => {
                if (await saveSources([...project.sources, { id, name: name.trim(), locales }])) {
                  setId("");
                  setName("");
                  setLocales(undefined);
                }
              }}
            >
              Add source
            </Button>
          </div>
        </div>
      </fieldset>

      <Dialog.Root open={deleting !== null} onOpenChange={(open) => !open && setDeleting(null)}>
        <Dialog className="p-6" size="lg">
          <Dialog.Title className="text-lg font-semibold">Delete {deleting?.name}?</Dialog.Title>
          <Dialog.Description className="mt-2 text-sm text-kumo-subtle">
            {deleting ? deleteSummary(draftsIn(server.layers, project.id, deleting.id)) : ""}
          </Dialog.Description>
          <div className="mt-6 flex flex-wrap justify-end gap-2">
            <Dialog.Close render={<Button variant="ghost">Cancel</Button>} />
            <Button
              variant="destructive"
              onClick={() => {
                const doomed = deleting;
                setDeleting(null);
                if (doomed) void saveSources(project.sources.filter((s) => s.id !== doomed.id));
              }}
            >
              Delete source
            </Button>
          </div>
        </Dialog>
      </Dialog.Root>
      {dialog}
    </Card>
  );
}

/** What deleting a source that was never published does: only the draft changes. */
function deleteSummary(drafts: number): string {
  const pending =
    drafts === 0
      ? ""
      : `${plural(drafts, "unpublished change")} in it can't be published after that; discard ${drafts === 1 ? "it" : "them"}.`;
  return `It was never published, so this only changes the draft. ${pending}`;
}

/** How many preferred translations a source has itself, looked up when `wanted`. Null until that's known. */
function useOwnTerms(project: Project, source: string, wanted: boolean): number | null {
  const { server, ask } = useStore();
  const some = server.sourcesWithEntries.includes(`${project.id}:${source}`);
  const [count, setCount] = useState<number | null>(null);
  const layers = sourceLocales(project, source).map((locale) => scopeKey({ project: project.id, source, locale }));
  const query = new URLSearchParams(layers.map((layer) => ["layer", layer])).toString();
  // Changes with every edit in these layers and every publish, so nobody's edit elsewhere looks this up again.
  const marks = JSON.stringify([server.publish, layers.map((layer) => server.layers[layer])]);
  useEffect(() => {
    if (!wanted || !some) return;
    const stop = new AbortController();
    ask<LayerGlossary>(`/api/glossary?${query}`, undefined, stop.signal)
      .then(({ entries, drafts }) => {
        const { terms } = applyChanges(toWorkspace(entries.map((e) => e.entity)), drafts);
        setCount(terms.filter((t) => t.scope.project === project.id && t.scope.source === source).length);
      })
      // The line then goes without the number.
      .catch(() => undefined);
    return () => stop.abort();
  }, [wanted, some, query, project.id, source, marks, ask]);
  return some ? count : 0;
}

function SourceRow({
  source,
  project,
  unpublished,
  onSave,
  onDelete,
}: {
  source: ContentSource;
  project: Project;
  unpublished: boolean;
  /** `opened` is the source as the form opened it. */
  onSave: (source: ContentSource, opened: ContentSource) => Promise<boolean>;
  onDelete: () => void;
}) {
  const { opened, form, edited, setForm, reset, saved } = useOpenedForm(source, sourceForm);
  const nameInput = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  const [editing, setEditing] = useState<"locales" | "content" | null>(null);
  const patch = (change: Partial<SourceForm>) => setForm({ ...form, ...change });
  const toggle = (section: "locales" | "content") => setEditing(editing === section ? null : section);
  const parsed = sourceFromForm(source.id, form);
  // The project may have lost a locale since the form was opened.
  const next = "source" in parsed ? (trimSources([parsed.source], project.locales)[0] ?? null) : null;
  const errors = "errors" in parsed ? parsed.errors : {};
  const dirty = JSON.stringify(next) !== JSON.stringify(source);
  const own = useOwnTerms(project, source.id, next !== null && changesLanguage(project, next));

  const save = async () => {
    if (!next) return;
    setBusy(true);
    if (await onSave(next, opened)) saved(next);
    setBusy(false);
  };

  return (
    <li className="flex flex-col gap-2 py-2.5">
      <div className="flex flex-wrap items-center gap-2">
        <Input
          ref={nameInput}
          size="sm"
          className="w-48"
          aria-label={`Name of source ${source.id}`}
          value={form.name}
          onChange={(e) => patch({ name: e.target.value })}
        />
        <code className="text-xs text-kumo-subtle">{source.id}</code>
        {source.id === DEFAULT_SOURCE ? <Badge variant="neutral">Default</Badge> : null}
        {unpublished ? <Badge variant="warning">Not published yet</Badge> : null}
        <span className="flex-1" />
        <Button size="xs" variant="ghost" aria-expanded={editing === "locales"} onClick={() => toggle("locales")}>
          {sourceLocalesText(source)}
        </Button>
        <Button
          size="xs"
          variant="ghost"
          aria-label={`Content settings of ${source.name}: ${contentSummary(source)}`}
          aria-expanded={editing === "content"}
          onClick={() => toggle("content")}
        >
          {contentSummary(source)}
        </Button>
        {source.id === DEFAULT_SOURCE ? null : (
          <Button size="xs" variant="ghost" shape="square" icon={<TrashIcon />} aria-label={`Delete ${source.name}`} onClick={onDelete} />
        )}
        {edited ? (
          <Button
            size="xs"
            variant="ghost"
            aria-label={`Reset ${source.name}`}
            disabled={busy}
            onClick={() => {
              reset();
              // The button goes, and focus with it.
              nameInput.current?.focus();
            }}
          >
            Reset
          </Button>
        ) : null}
        <Button size="xs" variant="primary" disabled={!dirty || !next?.name || busy} onClick={() => void save()}>
          Save to draft
        </Button>
      </div>
      {editing === "locales" ? (
        <SourceLocales
          label={source.name}
          projectLocales={project.locales}
          value={form.locales}
          onChange={(locales) => patch({ locales })}
        />
      ) : null}
      {editing === "content" ? (
        <ContentSettings project={project} form={form} errors={errors} onChange={patch} />
      ) : (
        Object.values(errors).map((error) => (
          <p key={error} className="text-xs text-kumo-danger">
            Content settings: {error}
          </p>
        ))
      )}
      {next
        ? sourceLocaleEffects(own, project, next).map((effect) => (
            <p key={effect} className="text-xs text-kumo-warning">
              {effect}
            </p>
          ))
        : null}
    </li>
  );
}

// Select needs a value for "not set".
const UNSET = "unset";

/** What the source's content looks like. Only the source locale can change a glossary. */
function ContentSettings({
  project,
  form,
  errors,
  onChange,
}: {
  project: Project;
  form: SourceForm;
  errors: SourceFormErrors;
  onChange: (change: Partial<SourceForm>) => void;
}) {
  return (
    <div className="flex flex-col gap-3 rounded-lg bg-kumo-recessed p-3">
      <div className="grid items-start gap-3 sm:grid-cols-3">
        <Input
          size="sm"
          label="Source locale"
          description="The language this content is written in."
          placeholder={`Project's (${project.sourceLocale ?? "not set"})`}
          value={form.sourceLocale}
          onChange={(e) => onChange({ sourceLocale: e.target.value })}
          {...(errors.sourceLocale ? { error: errors.sourceLocale } : {})}
        />
        <Select
          size="sm"
          label="Format"
          items={{ [UNSET]: "Not set", ...FORMAT_LABEL }}
          value={form.format ?? UNSET}
          onValueChange={(v) => onChange({ format: CONTENT_FORMATS.find((f) => f === v) })}
        />
        {form.format === "catalog" ? (
          <Select
            size="sm"
            label="Message syntax"
            items={{ [UNSET]: "Not set", ...SYNTAX_LABEL }}
            value={form.messageSyntax ?? UNSET}
            onValueChange={(v) => onChange({ messageSyntax: MESSAGE_SYNTAXES.find((s) => s === v) })}
          />
        ) : null}
      </div>
      {takesFields(form.format) ? (
        <InputArea
          size="sm"
          label="Fields to translate"
          description={
            hasFrontMatter(form.format)
              ? 'Front matter fields to translate, one per line, such as title, or ["a.b"] for a key with a dot in it. Leave empty to translate only the text.'
              : 'One per line, such as products.*.name. ** selects every string, and ["a.b"] a key with a dot in it.'
          }
          className="font-mono"
          rows={4}
          value={form.fields}
          onValueChange={(fields) => onChange({ fields })}
          {...(errors.fields ? { error: errors.fields } : {})}
        />
      ) : null}
      <p className="text-xs text-kumo-subtle">
        These are defaults for translation requests, not limits. Only a new source locale can lead to a new release.
      </p>
    </div>
  );
}

function Releases({ project }: { project: Project }) {
  const { server, act } = useStore();
  const releases = server.releases
    .filter((r) => r.project === project.id)
    .sort((x, y) => y.at.localeCompare(x.at) || x.source.localeCompare(y.source) || y.number - x.number);
  const pinOf = (source: string): number | null =>
    server.sourceDelivery.find((d) => d.project === project.id && d.source === source)?.pin ?? null;
  const publishedProject = server.workspace.projects[project.id];
  const retired = server.retiredSources.filter((r) => r.project === project.id).map((r) => r.source);
  const deleted = (source: string) => retired.includes(source);
  // Counts deleted sources too: their releases stay listed, so the Source column must stay.
  const several = new Set(releases.map((r) => r.source)).size > 1 || (publishedProject?.sources.length ?? 0) > 1;
  const locales = publishedProject ? sourceLocales(publishedProject, DEFAULT_SOURCE) : [];
  const [exportLocale, setExportLocale] = useState(locales[0] ?? "");
  const canPin = (source: string) => canDeliver(server.me.grants, project.id, source, server.retiredSources);
  const sourceName = (id: string) => project.sources.find((s) => s.id === id)?.name ?? id;

  return (
    <Card>
      <SectionHeader
        title={`${project.name} releases`}
        sub={`Numbered per source, and each language inside counts its own changes. One publish makes at most one release for each source of ${project.name} whose output changes (a glossary, a locale added or removed, or a README), and a release never changes.`}
        actions={
          locales.length > 0 ? (
            <>
              <Select
                aria-label="Locale to export"
                size="sm"
                className="w-28"
                items={Object.fromEntries(locales.map((l) => [l, l]))}
                value={exportLocale}
                onValueChange={(v) => v && setExportLocale(v)}
              />
              <ExportMenu project={project.id} locale={exportLocale} source={several ? sourceName(DEFAULT_SOURCE) : undefined} />
            </>
          ) : null
        }
      />
      <div className="mt-3 overflow-x-auto">
        <Table>
          <Table.Header>
            <Table.Row>
              {several ? <Table.Head>Source</Table.Head> : null}
              <Table.Head>Release</Table.Head>
              <Table.Head>Date</Table.Head>
              <Table.Head>What changed</Table.Head>
              <Table.Head>Languages</Table.Head>
              <Table.Head>Status</Table.Head>
              <Table.Head />
            </Table.Row>
          </Table.Header>
          <Table.Body>
            {releases.map((r) => {
              const pin = pinOf(r.source);
              const serving = pin ?? latestRelease(server.releases, project.id, r.source);
              return (
                <Table.Row key={`${r.source}@${r.number}`}>
                  {several ? <Table.Cell>{sourceName(r.source)}</Table.Cell> : null}
                  <Table.Cell className="font-semibold tabular-nums">{r.number}</Table.Cell>
                  <Table.Cell className="text-sm text-kumo-subtle">
                    {formatTime(r.at)}
                    <span className="block text-xs">{personName(server, r.by)}</span>
                  </Table.Cell>
                  <Table.Cell>{r.note || <span className="text-kumo-subtle">No note</span>}</Table.Cell>
                  <Table.Cell className="text-sm whitespace-nowrap tabular-nums">
                    {releaseLanguages(server.releases, r).map((line) => (
                      <span key={line} className={r.locales.length + r.dropped.length === 0 ? "block text-kumo-subtle" : "block"}>
                        {line}
                      </span>
                    ))}
                  </Table.Cell>
                  <Table.Cell>
                    {deleted(r.source) ? (
                      <Badge variant="neutral">Source deleted</Badge>
                    ) : r.number === serving ? (
                      <Badge variant={pin === null ? "success" : "info"}>{pin === null ? "Serving · latest" : "Serving · pinned"}</Badge>
                    ) : null}
                  </Table.Cell>
                  <Table.Cell className="text-right">
                    {canPin(r.source) && r.number !== pin && !deleted(r.source) ? (
                      <Button
                        size="xs"
                        variant="ghost"
                        onClick={() => void act(`/api/projects/${project.id}/pin`, { source: r.source, release: r.number })}
                      >
                        Pin {several ? `${sourceName(r.source)} ` : ""}to {r.number}
                      </Button>
                    ) : null}
                  </Table.Cell>
                </Table.Row>
              );
            })}
          </Table.Body>
        </Table>
        {releases.length === 0 ? <p className="p-4 text-center text-sm text-kumo-subtle">No releases yet.</p> : null}
      </div>
    </Card>
  );
}

function People() {
  const { server, post } = useStore();
  const [invite, setInvite] = useState("");
  const [link, setLink] = useState<SignInLink | null>(null);
  const passkeys = server.signIn === "passkeys";
  const createLink = async (email: string, title: string): Promise<boolean> => {
    const answer = await post<{ url: string }>("/api/auth/links", { email });
    if (answer) setLink({ title, url: answer.url });
    return answer !== null;
  };

  return (
    <Card>
      <SectionHeader
        title="People"
        sub={
          passkeys
            ? "Everyone who has signed in or been invited. Admins publish everywhere, invite people and manage this list."
            : "Everyone who has signed in. Admins publish everywhere and manage this list."
        }
      />
      {passkeys ? (
        <form
          className="mt-3 flex flex-wrap items-end gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            const email = invite.trim();
            void createLink(email, `Invite link for ${email}`).then((ok) => ok && setInvite(""));
          }}
        >
          <Input
            size="sm"
            className="w-64"
            type="email"
            required
            label="Invite someone"
            placeholder="name@example.com"
            value={invite}
            onChange={(e) => setInvite(e.target.value)}
          />
          <Button type="submit" size="sm" icon={<LinkIcon />}>
            Create invite link
          </Button>
        </form>
      ) : null}
      <ul className="mt-2 flex flex-col divide-y divide-kumo-hairline">
        {server.people.map((p) => (
          <PersonRow
            key={JSON.stringify(p)}
            person={p}
            {...(passkeys ? { onLink: () => void createLink(p.email, `Sign-in link for ${p.name}`) } : {})}
          />
        ))}
      </ul>
      <LinkDialog link={link} onClose={() => setLink(null)} />
      <div className="mt-3 flex flex-col gap-1.5 border-t border-kumo-hairline pt-3 text-xs text-kumo-subtle">
        <p>
          <b className="font-medium text-kumo-default">Publishers</b> publish their areas straight away and approve requests there.
        </p>
        <p>
          <b className="font-medium text-kumo-default">Everyone else</b> edits anything, then asks a publisher to approve.
        </p>
        <p>
          A change that touches several areas needs a publisher for all of them. A grant for one source covers only that source's own
          layers, not the project's or shared ones. Pinning a source needs a grant for it with every locale, not the All-locales layer. Read
          tokens are service accounts, which admins manage below.
        </p>
      </div>
    </Card>
  );
}

/** `onLink` is set when Constellation signs people in itself, so admins can send links and remove access. */
function PersonRow({ person, onLink }: { person: ConstellationOverview["people"][number]; onLink?: () => void }) {
  const { server, draft, act } = useStore();
  const [askRevoke, setAskRevoke] = useState(false);
  const [name, setName] = useState(person.name);
  const [grants, setGrants] = useState(person.grants);
  const [scope, setScope] = useState<PublishGrant>(EVERY_SCOPE);
  const isMe = person.email === server.me.email;
  const dirty = name.trim() !== person.name || JSON.stringify(grants) !== JSON.stringify(person.grants);

  return (
    <li className="py-3">
      <div className="flex flex-wrap items-center gap-2">
        <Avatar email={person.email} name={name || person.email} />
        <Input size="sm" className="w-40" aria-label={`Name of ${person.email}`} value={name} onChange={(e) => setName(e.target.value)} />
        <span className="text-xs text-kumo-subtle">
          {person.email}
          {isMe ? " (you)" : ""}
        </span>
        {person.admin ? <Badge variant="primary">Admin</Badge> : null}
        <span className="flex-1" />
        {onLink && !isMe ? (
          <>
            <Button size="xs" variant="ghost" icon={<LinkIcon />} onClick={onLink}>
              Sign-in link
            </Button>
            <Button size="xs" variant="ghost" icon={<UserMinusIcon />} onClick={() => setAskRevoke(true)}>
              Remove access
            </Button>
          </>
        ) : null}
        <Button
          size="xs"
          variant="primary"
          disabled={!dirty || name.trim() === ""}
          onClick={() => void act("/api/people", { email: person.email, name: name.trim(), grants })}
        >
          Save
        </Button>
      </div>
      <Dialog.Root open={askRevoke} onOpenChange={setAskRevoke}>
        <Dialog className="p-6" size="lg">
          <Dialog.Title className="text-lg font-semibold">Remove {person.name}'s access?</Dialog.Title>
          <Dialog.Description className="mt-2 text-sm text-kumo-subtle">
            Their passkeys and sign-in links stop working, they're signed out right away, and their publish rights are cleared. Their past
            changes stay. You can send them a new sign-in link later.
          </Dialog.Description>
          <div className="mt-6 flex flex-wrap justify-end gap-2">
            <Dialog.Close render={<Button variant="ghost">Cancel</Button>} />
            <Button
              variant="destructive"
              onClick={() => {
                setAskRevoke(false);
                void act("/api/auth/revoke", { email: person.email });
              }}
            >
              Remove access
            </Button>
          </div>
        </Dialog>
      </Dialog.Root>
      {person.admin ? (
        <p className="mt-2 pl-9 text-xs text-kumo-subtle">Publishes everything and manages people.</p>
      ) : (
        <div className="mt-2 flex flex-wrap items-center gap-1 pl-9 text-xs">
          <span className="text-kumo-subtle">Publishes:</span>
          {grants.length === 0 ? <span className="text-kumo-subtle">nothing, editor only</span> : null}
          {grants.map((g, i) => (
            <span
              key={`${g.project}-${g.source}-${g.locale}`}
              className="inline-flex items-center gap-1 rounded-md bg-kumo-tint px-1.5 py-0.5 ring ring-kumo-hairline"
            >
              {grantLabel(g, draft.projects)}
              {deadGrant(g, server.retiredSources) ? <Badge variant="warning">{deadGrant(g, server.retiredSources)}</Badge> : null}
              <button
                type="button"
                aria-label={`Remove ${grantLabel(g, draft.projects)}`}
                className="cursor-pointer text-kumo-subtle hover:text-kumo-default"
                onClick={() => setGrants(grants.filter((_, j) => j !== i))}
              >
                <XIcon size={10} />
              </button>
            </span>
          ))}
          <span className="flex-1" />
          <GrantScopePicker value={scope} onChange={setScope} />
          <Button
            size="xs"
            variant="ghost"
            icon={<PlusIcon />}
            disabled={grants.some((g) => sameGrantScope(g, scope))}
            onClick={() => setGrants([...grants, scope])}
          >
            Add
          </Button>
        </div>
      )}
    </li>
  );
}

const EVERY_SCOPE: PublishGrant = { project: "*", source: "*", locale: "*" };
const sameGrantScope = (a: PublishGrant, b: PublishGrant): boolean =>
  a.project === b.project && a.source === b.source && a.locale === b.locale;

/** Project, source (when the project has several) and locale of a grant, for people and service accounts alike. */
function GrantScopePicker({ value, onChange }: { value: PublishGrant; onChange: (scope: PublishGrant) => void }) {
  const { draft } = useStore();
  const sources = grantSources(draft.projects, value.project);
  return (
    <>
      <Select
        aria-label="Project to grant"
        size="xs"
        className="w-32"
        items={{
          "*": "All projects",
          [SHARED]: "Shared layers",
          ...Object.fromEntries(Object.values(draft.projects).map((s) => [s.id, s.name])),
        }}
        value={value.project}
        onValueChange={(v) => v && onChange({ ...value, project: v, source: "*" })}
      />
      {sources.length > 0 ? (
        <Select
          aria-label="Source to grant"
          size="xs"
          className="w-32"
          items={{ "*": "All sources", ...Object.fromEntries(sources.map((s) => [s.id, s.name])) }}
          value={value.source}
          onValueChange={(v) => v && onChange({ ...value, source: v })}
        />
      ) : null}
      <Select
        aria-label="Locale to grant"
        size="xs"
        className="w-32"
        items={{ "*": "Every locale", [ALL_LOCALES]: "All-locales layer", ...Object.fromEntries(allLocales(draft).map((l) => [l, l])) }}
        value={value.locale}
        onValueChange={(v) => v && onChange({ ...value, locale: v })}
      />
    </>
  );
}

const PERMISSION_LABEL: Record<Permission, string> = {
  translate: "Translate",
  "glossary:read": "Download glossaries",
  "glossary:draft": "Ask to publish changes",
  "usage:read": "See usage",
};

function ServiceAccounts() {
  const { server, post } = useStore();
  const [name, setName] = useState("");
  const [shown, setShown] = useState<ShownKey | null>(null);
  const [busy, setBusy] = useState(false);
  const create = async () => {
    setBusy(true);
    const answer = await post<{ key: { secret: string } }>("/api/service-accounts", {
      name: name.trim(),
      grants: [],
      key: { name: FIRST_KEY },
    });
    setBusy(false);
    if (!answer) return;
    setShown({ name: name.trim(), key: answer.key.secret });
    setName("");
  };

  return (
    <Card>
      <SectionHeader
        title="Service accounts"
        sub="Builds, CI and other machines. Each has its own keys or linked machine identities, and permissions per project, source and locale. Disable one to stop it; its history stays."
      />
      <form
        className="mt-3 flex flex-wrap items-end gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          if (name.trim() !== "" && !busy) void create();
        }}
      >
        <Input
          size="sm"
          className="w-64"
          required
          label="Add a service account"
          placeholder="Mobile CI"
          value={name}
          onChange={(e) => setName(e.target.value)}
        />
        <Button type="submit" size="sm" icon={<PlusIcon />} disabled={name.trim() === "" || busy} loading={busy}>
          Create
        </Button>
      </form>
      <KeyOnce shown={shown} onClose={() => setShown(null)} />
      <ul className="mt-2 flex flex-col divide-y divide-kumo-hairline">
        {server.serviceAccounts.map((a) => (
          <ServiceAccountRow key={JSON.stringify(a)} account={a} onKey={setShown} />
        ))}
      </ul>
      {server.serviceAccounts.length === 0 ? <p className="p-4 text-center text-sm text-kumo-subtle">No service accounts yet.</p> : null}
      <p className="mt-3 border-t border-kumo-hairline pt-3 text-xs text-kumo-subtle">
        Downloading glossaries and seeing usage need every locale, because a bundle holds them all. Asking to publish only creates approval
        requests; publishing and approving stay with people. Translating never downloads glossaries. To replace a key without downtime, add
        a new one, move callers to it, wait until the old one's last use stops changing, then revoke it.
      </p>
    </Card>
  );
}

function ServiceAccountRow({ account, onKey }: { account: ServiceAccount; onKey: (shown: ShownKey) => void }) {
  const { server, draft, act } = useStore();
  const [name, setName] = useState(account.name);
  const [grants, setGrants] = useState(account.grants);
  const [scope, setScope] = useState<PublishGrant>(EVERY_SCOPE);
  const [permissions, setPermissions] = useState<Permission[]>([]);
  const candidate: AccountGrant = { ...scope, permissions };
  const problem = permissions.length === 0 ? null : accountGrantProblem(candidate);
  const dirty = name.trim() !== account.name || JSON.stringify(grants) !== JSON.stringify(account.grants);
  const update = (fields: Pick<ServiceAccount, "name" | "grants" | "disabled">) => void act(`/api/service-accounts/${account.id}`, fields);

  return (
    <li className="py-3">
      <div className="flex flex-wrap items-center gap-2">
        <Avatar email={account.id} name={name || account.name} />
        <Input size="sm" className="w-48" aria-label={`Name of ${account.name}`} value={name} onChange={(e) => setName(e.target.value)} />
        {account.disabled ? <Badge variant="warning">Disabled</Badge> : null}
        <span className="flex-1" />
        {/* Leaves unsaved edits out, so enabling never puts a grant live that wasn't saved. */}
        <Button
          size="xs"
          variant="ghost"
          onClick={() => update({ name: account.name, grants: account.grants, disabled: !account.disabled })}
        >
          {account.disabled ? "Enable" : "Disable"}
        </Button>
        <Button
          size="xs"
          variant="primary"
          disabled={!dirty || name.trim() === ""}
          onClick={() => update({ name: name.trim(), grants, disabled: account.disabled })}
        >
          Save
        </Button>
      </div>
      <AccountCredentials account={account} onKey={onKey} />
      <div className="mt-2 flex flex-wrap items-center gap-1 pl-9 text-xs">
        {grants.length === 0 ? <span className="text-kumo-subtle">No permissions yet</span> : null}
        {grants.map((g, i) => (
          <span
            key={`${g.project}-${g.source}-${g.locale}-${g.permissions.join()}`}
            className="inline-flex items-center gap-1 rounded-md bg-kumo-tint px-1.5 py-0.5 ring ring-kumo-hairline"
          >
            {grantLabel(g, draft.projects)}: {g.permissions.map((p) => PERMISSION_LABEL[p]).join(", ")}
            {deadGrant(g, server.retiredSources) ? <Badge variant="warning">{deadGrant(g, server.retiredSources)}</Badge> : null}
            <button
              type="button"
              aria-label={`Remove ${grantLabel(g, draft.projects)}`}
              className="cursor-pointer text-kumo-subtle hover:text-kumo-default"
              onClick={() => setGrants(grants.filter((_, j) => j !== i))}
            >
              <XIcon size={10} />
            </button>
          </span>
        ))}
      </div>
      <div className="mt-2 flex flex-wrap items-center gap-2 pl-9 text-xs">
        <GrantScopePicker value={scope} onChange={setScope} />
        {PERMISSIONS.map((p) => (
          <Checkbox
            key={p}
            label={PERMISSION_LABEL[p]}
            checked={permissions.includes(p)}
            onCheckedChange={(on) => setPermissions(PERMISSIONS.filter((q) => (q === p ? on : permissions.includes(q))))}
          />
        ))}
        <Button
          size="xs"
          variant="ghost"
          icon={<PlusIcon />}
          disabled={
            permissions.length === 0 ||
            problem !== null ||
            grants.some(
              (g) =>
                sameGrantScope(g, scope) &&
                g.permissions.length === permissions.length &&
                permissions.every((p) => g.permissions.includes(p)),
            )
          }
          onClick={() => setGrants([...grants, candidate])}
        >
          Add
        </Button>
        {problem ? <span className="text-kumo-warning">{problem}</span> : null}
      </div>
    </li>
  );
}

/** An account's keys and linked machine identities, with what each was last used for. Revoked and expired ones are folded away. */
function AccountCredentials({ account, onKey }: { account: ServiceAccount; onKey: (shown: ShownKey) => void }) {
  const { server, act, post } = useStore();
  const [adding, setAdding] = useState<Credential["kind"] | null>(null);
  const [name, setName] = useState("");
  const [subject, setSubject] = useState("");
  const [expires, setExpires] = useState("");
  const [showOld, setShowOld] = useState(false);
  const [revoking, setRevoking] = useState<Credential | null>(null);
  const [busy, setBusy] = useState(false);
  const at = new Date().toISOString();
  const mine = server.credentials.filter((c) => c.account === account.id);
  const current = mine.filter((c) => credentialStatus(c, at) === "active");
  const old = mine.filter((c) => credentialStatus(c, at) !== "active");
  const base = `/api/service-accounts/${account.id}`;
  const close = () => {
    setAdding(null);
    setName("");
    setSubject("");
    setExpires("");
  };
  const add = async () => {
    const fields = { name: name.trim(), expiresAt: expiryOf(expires) };
    setBusy(true);
    let added: object | null;
    if (adding === "key") {
      const answer = await post<{ secret: string }>(`${base}/keys`, fields);
      if (answer) onKey({ name: `${account.name} (${fields.name})`, key: answer.secret });
      added = answer;
    } else added = await act(`${base}/identities`, { ...fields, subject: subject.trim() });
    setBusy(false);
    if (added) close();
  };

  return (
    <div className="mt-2 pl-9 text-xs">
      {current.length === 0 ? <p className="text-kumo-warning">No keys or linked identities, so it can't call Constellation.</p> : null}
      <ul className="flex flex-col gap-1">
        {[...current, ...(showOld ? old : [])].map((c) => {
          const status = credentialStatus(c, at);
          return (
            <li key={c.id} className="flex flex-wrap items-center gap-2">
              <Badge variant="neutral">{c.kind === "key" ? "Key" : "Machine identity"}</Badge>
              <span className="font-medium">{c.name}</span>
              {c.subject ? <code className="font-mono">{c.subject}</code> : null}
              <span className="text-kumo-subtle">
                Added {formatTime(c.createdAt)} by {personName(server, c.createdBy)} ·{" "}
                {c.lastUsedAt ? `last used ${formatTime(c.lastUsedAt)}` : "never used"}
                {c.expiresAt ? ` · ${status === "expired" ? "expired" : "expires"} ${formatTime(c.expiresAt)}` : ""}
              </span>
              {status === "revoked" ? <Badge variant="warning">Revoked</Badge> : null}
              {status === "expired" ? <Badge variant="warning">Expired</Badge> : null}
              {/* An expired identity still holds its Client ID until revoked. */}
              {status !== "revoked" ? (
                <Button size="xs" variant="ghost" onClick={() => setRevoking(c)}>
                  Revoke
                </Button>
              ) : null}
            </li>
          );
        })}
      </ul>
      {old.length > 0 ? (
        <button type="button" className="mt-1 cursor-pointer text-kumo-subtle underline" onClick={() => setShowOld(!showOld)}>
          {showOld ? "Hide" : "Show"} {old.length} revoked or expired
        </button>
      ) : null}
      {adding ? (
        <form
          className="mt-2 flex flex-wrap items-end gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            if (!busy) void add();
          }}
        >
          <Input
            size="sm"
            className="w-40"
            required
            label={adding === "key" ? "Key name" : "Name"}
            placeholder={adding === "key" ? "CI 2027" : "Deploy pipeline"}
            value={name}
            onChange={(e) => setName(e.target.value)}
          />
          {adding === "identity" ? (
            <Input
              size="sm"
              className="w-72"
              required
              label="Access service token Client ID"
              placeholder="0123abcd.access"
              value={subject}
              onChange={(e) => setSubject(e.target.value)}
            />
          ) : null}
          <Input
            size="sm"
            className="w-40"
            type="date"
            label="Expires (optional)"
            value={expires}
            onChange={(e) => setExpires(e.target.value)}
          />
          <Button
            type="submit"
            size="sm"
            disabled={name.trim() === "" || (adding === "identity" && subject.trim() === "") || busy}
            loading={busy}
          >
            {adding === "key" ? "Add key" : "Link"}
          </Button>
          <Button size="sm" variant="ghost" onClick={close}>
            Cancel
          </Button>
        </form>
      ) : (
        <div className="mt-1 flex flex-wrap gap-1">
          <Button size="xs" variant="ghost" icon={<PlusIcon />} onClick={() => setAdding("key")}>
            Add key
          </Button>
          <Button size="xs" variant="ghost" icon={<LinkIcon />} onClick={() => setAdding("identity")}>
            Link machine identity
          </Button>
        </div>
      )}
      <Dialog.Root open={revoking !== null} onOpenChange={(open) => (open ? null : setRevoking(null))}>
        <Dialog className="p-6" size="lg">
          <Dialog.Title className="text-lg font-semibold">Revoke “{revoking?.name}”?</Dialog.Title>
          <Dialog.Description className="mt-2 text-sm text-kumo-subtle">
            Callers using it stop working right away. Its history stays, under {account.name}.
          </Dialog.Description>
          <div className="mt-6 flex flex-wrap justify-end gap-2">
            <Dialog.Close render={<Button variant="ghost">Cancel</Button>} />
            <Button
              variant="destructive"
              onClick={() => {
                const credential = revoking;
                setRevoking(null);
                if (credential) void act(`${base}/credentials/${credential.id}/revoke`);
              }}
            >
              Revoke
            </Button>
          </div>
        </Dialog>
      </Dialog.Root>
    </div>
  );
}
