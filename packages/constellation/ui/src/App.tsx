import { Badge, Banner, Button, DropdownMenu, Empty, Popover, Select, Tabs } from "@cloudflare/kumo";
import { CaretDownIcon, InfoIcon, LinkIcon, PlusIcon, SignOutIcon, SparkleIcon, WarningCircleIcon } from "@phosphor-icons/react";
import { useEffect, useState } from "react";
import {
  ALL_LOCALES,
  ALL_SOURCES,
  type ListKind,
  SHARED,
  type Scope,
  allLocales,
  bulkOff,
  canPublish,
  layersFor,
  localeVersion,
  sameScope,
  scopeKey,
  sourceLabel,
  sourceLocales,
} from "../../src/index.js";
import { databaseText, languageName, projectName, sourceName } from "./describe";
import { GlossaryArea } from "./GlossaryArea";
import { PublishDialog } from "./PublishDialog";
import { showsSources, usesLocale } from "./sources";
import { Activity } from "./screens/Activity";
import { DoNotTranslate } from "./screens/DoNotTranslate";
import { ForHumans } from "./screens/ForHumans";
import { InflectionRules } from "./screens/InflectionRules";
import { Models } from "./screens/Models";
import { Rules } from "./screens/Rules";
import { Projects } from "./screens/Projects";
import { Coverage, Terminology } from "./screens/Terminology";
import { type Tab, partStatus, useLayers, useStore } from "./state";
import { openGlossary } from "./ticks";
import { Avatar, Card, ErrorBanner, LISTS, LinkDialog, ScopeBadge, type SignInLink, plural } from "./ui";

const TABS: { value: Tab; label: string }[] = [
  { value: "rules", label: "Rules" },
  { value: "humans", label: "For Humans" },
  { value: "dnt", label: "Do not translate" },
  { value: "terms", label: "Preferred translations" },
  { value: "inflections", label: "Inflection rules" },
  { value: "models", label: "Models" },
  { value: "projects", label: "Projects & releases" },
  { value: "activity", label: "Activity" },
];

export function App() {
  const { server, draft, unpublished, tab, setTab, view, setView, setPublishOpen } = useStore();
  const me = server.me;
  const locales = allLocales(draft);
  const pending = server.requests.filter(
    (r) => r.status === "pending" && r.by !== me.email && r.scopes.every((s) => canPublish(me.grants, s, server.retiredSources)),
  ).length;
  const noProjects = Object.keys(draft.projects).length === 0;
  // Inflection rules belong to languages, not to a project or locale.
  const scoped = openGlossary(tab, view) !== null && !noProjects;
  const inOneGlossary = tab === "rules" || tab === "humans" || tab === "dnt" || (tab === "terms" && view.locale !== ALL_LOCALES);
  const tabs = TABS.filter((t) => t.value !== "models" || server.models !== null).map((t) =>
    t.value === "activity" && pending > 0
      ? {
          value: t.value,
          label: (
            <span className="flex items-center gap-1.5">
              {t.label}
              <Badge variant="primary">{pending}</Badge>
            </span>
          ),
        }
      : t,
  );

  // A discarded project, source or locale leaves the view pointing at nothing.
  const project = draft.projects[view.project];
  const staleProject = view.project !== SHARED && !project;
  const sourcePicker = project !== undefined && showsSources(server.sourcesWithEntries, project);
  // A view left on a source with the picker hidden couldn't get back to the project's layers.
  const staleSource = view.source !== ALL_SOURCES && (!project?.sources.some((s) => s.id === view.source) || !sourcePicker);
  // Only the locales the server takes edits in, so a draft removing one from the project or source leaves the view too.
  const used = !project ? locales : staleSource || view.source === ALL_SOURCES ? project.locales : sourceLocales(project, view.source);
  const viewLocales = locales.filter((l) => used.includes(l));
  const staleLocale = view.locale !== ALL_LOCALES && !viewLocales.includes(view.locale);
  useEffect(() => {
    if (staleProject || staleSource || staleLocale)
      setView({
        project: staleProject ? SHARED : view.project,
        source: staleSource ? ALL_SOURCES : view.source,
        locale: staleLocale ? ALL_LOCALES : view.locale,
      });
  }, [staleProject, staleSource, staleLocale, view, setView]);

  return (
    <div className="isolate mx-auto flex min-h-screen max-w-6xl flex-col gap-3 p-4">
      <header className="flex flex-wrap items-center gap-3">
        <div className="mr-2 flex items-center gap-2 font-semibold text-kumo-strong">
          <SparkleIcon weight="fill" className="text-kumo-brand" size={18} />
          PolyStella <span className="font-medium text-kumo-subtle">Constellation</span>
        </div>
        <Tabs variant="segmented" size="sm" tabs={tabs} value={tab} onValueChange={(v) => setTab(v as Tab)} />
        <span className="flex-1" />
        {scoped && tab !== "models" ? <WhatWins /> : null}
        <Me />
      </header>

      {/* In view wherever the page is scrolled: the button that failed can be far down. */}
      <ErrorBanner className="sticky top-2 z-10" />

      {server.database?.almostFull ? (
        <Banner
          variant="alert"
          icon={<WarningCircleIcon />}
          title={`The database is almost full: ${databaseText(server.database)}`}
          description="When it is full, nobody can save or publish. Discard drafts nobody needs, or ask whoever runs this app to make room or raise the maximum."
        />
      ) : null}

      <div className="flex flex-wrap items-center gap-2">
        {scoped ? (
          <>
            <Select
              aria-label="Project"
              size="sm"
              className="w-36"
              items={{ [SHARED]: "All projects", ...Object.fromEntries(Object.values(draft.projects).map((s) => [s.id, s.name])) }}
              value={view.project}
              onValueChange={(v) => v && setView({ ...view, project: v, source: ALL_SOURCES })}
            />
            {project && sourcePicker ? (
              <Select
                aria-label="Source"
                size="sm"
                className="w-40"
                items={{ [ALL_SOURCES]: "All sources", ...Object.fromEntries(project.sources.map((s) => [s.id, s.name])) }}
                value={view.source}
                onValueChange={(v) => v && setView({ ...view, source: v })}
              />
            ) : null}
            <Select
              aria-label="Locale"
              size="sm"
              className="w-44"
              items={{ [ALL_LOCALES]: "All locales", ...Object.fromEntries(viewLocales.map((l) => [l, languageName(l)])) }}
              value={view.locale}
              onValueChange={(v) => v && setView({ ...view, locale: v })}
            />
            <span className="text-sm text-kumo-subtle">Editing</span>
            <ScopeBadge scope={view} />
            <LanguageVersion />
          </>
        ) : null}
        <div className="ml-auto flex items-center gap-2 whitespace-nowrap">
          {unpublished > 0 ? <Badge variant="warning">{plural(unpublished, "unpublished change")}</Badge> : null}
          <Button variant="primary" size="sm" disabled={unpublished === 0} onClick={() => setPublishOpen(true)}>
            Review &amp; publish
          </Button>
        </div>
      </div>

      <main className="flex-1">
        {noProjects && tab !== "projects" && tab !== "activity" ? (
          <Card>
            <Empty
              title="Add your first project"
              description="Constellation publishes one glossary bundle per content source. Add a project and its locales to start writing rules and terms for it."
              contents={
                <Button variant="primary" icon={<PlusIcon />} onClick={() => setTab("projects")}>
                  Add a project
                </Button>
              }
            />
          </Card>
        ) : (
          <>
            {inOneGlossary ? (
              <GlossaryArea>
                {tab === "rules" && <Rules />}
                {tab === "humans" && <ForHumans />}
                {tab === "dnt" && <DoNotTranslate />}
                {tab === "terms" && <Terminology />}
              </GlossaryArea>
            ) : null}
            {tab === "terms" && !inOneGlossary ? <Coverage /> : null}
            {tab === "inflections" && <InflectionRules />}
            {tab === "models" && <Models />}
            {tab === "projects" && <Projects />}
            {tab === "activity" && <Activity />}
          </>
        )}
      </main>

      <PublishDialog />
    </div>
  );
}

function Me() {
  const { server, post } = useStore();
  const [link, setLink] = useState<SignInLink | null>(null);
  const me = server.me;
  const who = (
    <span className="flex items-center gap-1.5 text-left text-sm">
      <Avatar email={me.email} name={me.name} />
      <span className="min-w-0">
        <span className="block font-medium">{me.name}</span>
        <span className="block text-xs text-kumo-subtle">{me.admin ? "Admin" : me.email}</span>
      </span>
    </span>
  );
  if (server.signIn !== "passkeys") return who;

  const linkForMe = async () => {
    const answer = await post<{ url: string }>("/api/auth/links", { email: me.email });
    if (answer) setLink({ title: "Sign-in link for another device", url: answer.url });
  };
  const signOut = async () => {
    if (await post("/api/auth/sign-out", {})) location.reload();
  };

  return (
    <>
      <DropdownMenu>
        <DropdownMenu.Trigger
          render={<button type="button" className="flex cursor-pointer items-center gap-1 rounded-lg p-1 hover:bg-kumo-tint" />}
        >
          {who}
          <CaretDownIcon size={12} className="text-kumo-subtle" />
        </DropdownMenu.Trigger>
        <DropdownMenu.Content>
          <DropdownMenu.Item icon={<LinkIcon />} onClick={() => void linkForMe()}>
            Sign-in link for another device
          </DropdownMenu.Item>
          <DropdownMenu.Item icon={<SignOutIcon />} onClick={() => void signOut()}>
            Sign out
          </DropdownMenu.Item>
        </DropdownMenu.Content>
      </DropdownMenu>
      <LinkDialog link={link} onClose={() => setLink(null)} />
    </>
  );
}

function LanguageVersion() {
  const { server, draft, view } = useStore();
  const { project, source, locale } = view;
  if (locale === ALL_LOCALES) return null;
  if (project !== SHARED) {
    const config = draft.projects[project];
    if (!config) return null;
    const using = config.sources.filter((s) => (source === ALL_SOURCES || s.id === source) && usesLocale(config, s.id, locale));
    if (using.length === 0) return null;
    const version = (id: string) => localeVersion(server.releases, project, id, locale);
    const [only] = using;
    return (
      <span className="text-sm text-kumo-subtle tabular-nums">
        · published as {only && using.length === 1 ? `v${version(only.id)}` : using.map((s) => `v${version(s.id)} on ${s.name}`).join(", ")}
      </span>
    );
  }
  // Shared layers feed every source, so list each source that publishes the locale.
  const perProject = Object.values(draft.projects).flatMap((p) =>
    p.sources
      .filter((s) => usesLocale(p, s.id, locale))
      .map((s) => `v${localeVersion(server.releases, p.id, s.id, locale)} on ${sourceLabel(p, s.id)}`),
  );
  if (perProject.length === 0) return null;
  return (
    <span className="text-sm text-kumo-subtle tabular-nums">
      · {locale} is {perProject.join(", ")}
    </span>
  );
}

function WhatWins() {
  const { screen, view, label } = useStore();
  const { draft } = useLayers([view]);
  const { ready, problem } = partStatus(screen, view);
  const layers = layersFor(view).reverse();
  const cells = LISTS.length * layers.length;

  const cell = (kind: ListKind, layer: Scope): string => {
    if (!ready) return "";
    const setting = bulkOff(view, draft.projects, kind);
    if ((setting.useShared && layer.project === SHARED) || (setting.sourceLocale && layer.source === ALL_SOURCES)) return "off";
    if (kind === "terms" && layer.locale === ALL_LOCALES) return "–";
    const entries = (kind === "rules" ? draft.rules : kind === "terms" ? draft.terms : draft.dnt).filter((e) => sameScope(e.scope, layer));
    const off = draft.markers.filter((m) => m.list === kind && m.state === "off" && sameScope(m.scope, layer)).length;
    return `${entries.length}${off > 0 ? ` −${off}` : ""}`;
  };

  return (
    <Popover.Root>
      <Popover.Trigger render={<Button size="sm" icon={<InfoIcon />} />}>What wins</Popover.Trigger>
      <Popover.Portal>
        <Popover.Positioner side="bottom" align="end">
          <Popover.Popup className={`${view.source === ALL_SOURCES ? "w-[28rem]" : "w-[38rem]"} max-w-[calc(100vw-2rem)]`}>
            <Popover.Title>What wins in {label(view)}</Popover.Title>
            <Popover.Description>
              Lower rows beat higher rows. Within a row, right beats left. The darker the cell, the more it wins.
            </Popover.Description>
            {ready ? null : (
              <p className="mt-2 text-sm text-kumo-subtle">{problem ? "The number of entries couldn't be loaded." : "Loading…"}</p>
            )}
            <table className="mt-3 w-full border-separate border-spacing-1 text-xs">
              <thead>
                <tr>
                  <th />
                  {layers.map((l) => (
                    <th key={scopeKey(l)} className="pb-1 align-bottom font-normal">
                      <ScopeBadge
                        scope={l}
                        {...(l.project !== SHARED && l.locale === ALL_LOCALES
                          ? {
                              label:
                                l.source === ALL_SOURCES
                                  ? projectName(draft.projects, l.project)
                                  : sourceName(draft.projects, l.project, l.source),
                            }
                          : {})}
                      />
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {LISTS.map(({ kind, label }, row) => (
                  <tr key={kind}>
                    <th className="pr-1 text-left font-medium whitespace-nowrap">{label}</th>
                    {layers.map((l, col) => {
                      // The list type decides first: a preferred translation from any layer beats Do not translate from any layer.
                      const strength = (row * layers.length + col + 1) / cells;
                      return (
                        <td
                          key={scopeKey(l)}
                          className={`rounded-md py-1.5 text-center tabular-nums ${strength > 0.7 ? "text-white" : "text-kumo-default"}`}
                          style={{
                            background: `color-mix(in oklab, var(--color-kumo-brand) ${Math.round(strength * 85)}%, var(--color-kumo-base))`,
                          }}
                        >
                          {cell(kind, l)}
                        </td>
                      );
                    })}
                  </tr>
                ))}
              </tbody>
            </table>
            <p className="mt-2 rounded-lg bg-kumo-recessed p-2 text-xs text-kumo-subtle">
              <b className="font-medium text-kumo-default">Example:</b> API is on Do not translate in Global, but de-DE has a preferred
              translation “die API”. Preferred translations are lower in the grid, so German pages use “die API”.
            </p>
          </Popover.Popup>
        </Popover.Positioner>
      </Popover.Portal>
    </Popover.Root>
  );
}
