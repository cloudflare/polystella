import { Badge, Banner, Button, DropdownMenu, Empty, Popover, Select, Tabs } from "@cloudflare/kumo";
import { CaretDownIcon, InfoIcon, LinkIcon, PlusIcon, SignOutIcon, SparkleIcon, WarningCircleIcon, XIcon } from "@phosphor-icons/react";
import { useEffect, useState } from "react";
import {
  ALL_LOCALES,
  type ListKind,
  SHARED,
  type Scope,
  allLocales,
  canPublish,
  layersFor,
  localeVersion,
  sameScope,
  scopeKey,
} from "../../src/index.js";
import { languageName } from "./describe";
import { PublishDialog } from "./PublishDialog";
import { Activity } from "./screens/Activity";
import { DoNotTranslate } from "./screens/DoNotTranslate";
import { ForHumans } from "./screens/ForHumans";
import { Rules } from "./screens/Rules";
import { Sites } from "./screens/Sites";
import { Terminology } from "./screens/Terminology";
import { type Tab, useStore } from "./state";
import { Avatar, Card, LinkDialog, ScopeBadge, type SignInLink, plural } from "./ui";

const TABS: { value: Tab; label: string }[] = [
  { value: "rules", label: "Rules" },
  { value: "humans", label: "For Humans" },
  { value: "dnt", label: "Do not translate" },
  { value: "terms", label: "Terminology" },
  { value: "sites", label: "Sites & releases" },
  { value: "activity", label: "Activity" },
];

export function App() {
  const { server, draft, tab, setTab, view, setView, setPublishOpen, error, setError } = useStore();
  const me = server.me;
  const locales = allLocales(draft);
  const pending = server.requests.filter(
    (r) => r.status === "pending" && r.by !== me.email && r.changes.every((c) => canPublish(me.grants, c.scope)),
  ).length;
  const noSites = Object.keys(draft.sites).length === 0;
  const scoped = tab !== "sites" && tab !== "activity" && !noSites;
  const tabs = TABS.map((t) =>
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

  // A discarded site or locale leaves the view pointing at nothing.
  const staleSite = view.site !== SHARED && !draft.sites[view.site];
  const staleLocale = view.locale !== ALL_LOCALES && !locales.includes(view.locale);
  useEffect(() => {
    if (staleSite || staleLocale) setView({ site: staleSite ? SHARED : view.site, locale: staleLocale ? ALL_LOCALES : view.locale });
  }, [staleSite, staleLocale, view, setView]);

  return (
    <div className="mx-auto flex min-h-screen max-w-6xl flex-col gap-3 p-4">
      <header className="flex flex-wrap items-center gap-3">
        <div className="mr-2 flex items-center gap-2 font-semibold text-kumo-strong">
          <SparkleIcon weight="fill" className="text-kumo-brand" size={18} />
          PolyStella <span className="font-medium text-kumo-subtle">Constellation</span>
        </div>
        <Tabs variant="segmented" size="sm" tabs={tabs} value={tab} onValueChange={(v) => setTab(v as Tab)} />
        <span className="flex-1" />
        {scoped ? <WhatWins /> : null}
        <Me />
      </header>

      {error ? (
        <Banner
          variant="error"
          icon={<WarningCircleIcon />}
          title="Something went wrong"
          description={error}
          action={<Button size="sm" variant="ghost" shape="square" icon={<XIcon />} aria-label="Dismiss" onClick={() => setError(null)} />}
        />
      ) : null}

      <div className="flex flex-wrap items-center gap-2">
        {scoped ? (
          <>
            <Select
              aria-label="Site"
              size="sm"
              className="w-36"
              items={{ [SHARED]: "All sites", ...Object.fromEntries(Object.values(draft.sites).map((s) => [s.id, s.name])) }}
              value={view.site}
              onValueChange={(v) => v && setView({ ...view, site: v })}
            />
            <Select
              aria-label="Locale"
              size="sm"
              className="w-44"
              items={{ [ALL_LOCALES]: "All locales", ...Object.fromEntries(locales.map((l) => [l, languageName(l)])) }}
              value={view.locale}
              onValueChange={(v) => v && setView({ ...view, locale: v })}
            />
            <span className="text-sm text-kumo-subtle">Editing</span>
            <ScopeBadge scope={view} />
            <LanguageVersion />
          </>
        ) : null}
        <span className="flex-1" />
        {server.drafts.length > 0 ? <Badge variant="warning">{plural(server.drafts.length, "unpublished change")}</Badge> : null}
        <Button variant="primary" size="sm" disabled={server.drafts.length === 0} onClick={() => setPublishOpen(true)}>
          Review &amp; publish
        </Button>
      </div>

      <main className="flex-1">
        {noSites && tab !== "sites" && tab !== "activity" ? (
          <Card>
            <Empty
              title="Add your first site"
              description="Constellation publishes one glossary bundle per site. Add a site and its locales to start writing rules and terms for it."
              contents={
                <Button variant="primary" icon={<PlusIcon />} onClick={() => setTab("sites")}>
                  Add a site
                </Button>
              }
            />
          </Card>
        ) : (
          <>
            {tab === "rules" && <Rules />}
            {tab === "humans" && <ForHumans />}
            {tab === "dnt" && <DoNotTranslate />}
            {tab === "terms" && <Terminology />}
            {tab === "sites" && <Sites />}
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

/** Lowest priority first, so the grid reads top-left to bottom-right like layers stacking up. */
const LISTS_BY_PRIORITY: { kind: ListKind; title: string }[] = [
  { kind: "rules", title: "Rules" },
  { kind: "dnt", title: "Do not translate" },
  { kind: "terms", title: "Terminology" },
];

function LanguageVersion() {
  const { server, draft, view } = useStore();
  const { site, locale } = view;
  if (locale === ALL_LOCALES) return null;
  if (site !== SHARED)
    return <span className="text-sm text-kumo-subtle tabular-nums">· published as v{localeVersion(server.releases, site, locale)}</span>;
  const perSite = Object.values(draft.sites)
    .filter((s) => s.locales.includes(locale))
    .map((s) => `v${localeVersion(server.releases, s.id, locale)} on ${s.name}`);
  if (perSite.length === 0) return null;
  return (
    <span className="text-sm text-kumo-subtle tabular-nums">
      · {locale} is {perSite.join(", ")}
    </span>
  );
}

function WhatWins() {
  const { draft, view, label } = useStore();
  const layers = layersFor(view).reverse();
  const cells = LISTS_BY_PRIORITY.length * layers.length;

  const cell = (kind: ListKind, layer: Scope): string => {
    if (view.site !== SHARED && layer.site === SHARED && draft.sites[view.site]?.useShared[kind] === false) return "off";
    if (kind === "rules") return String(draft.rules.filter((r) => sameScope(r.scope, layer)).length);
    if (kind === "terms") return layer.locale === ALL_LOCALES ? "–" : String(draft.terms.filter((t) => sameScope(t.scope, layer)).length);
    const entries = draft.dnt.filter((d) => sameScope(d.scope, layer));
    const removed = entries.filter((d) => d.action === "remove").length;
    return `${entries.length - removed}${removed > 0 ? ` −${removed}` : ""}`;
  };

  return (
    <Popover.Root>
      <Popover.Trigger render={<Button size="sm" icon={<InfoIcon />} />}>What wins</Popover.Trigger>
      <Popover.Portal>
        <Popover.Positioner side="bottom" align="end">
          <Popover.Popup className="w-[28rem] max-w-[calc(100vw-2rem)]">
            <Popover.Title>What wins in {label(view)}</Popover.Title>
            <Popover.Description>
              Lower rows beat higher rows. Within a row, right beats left. The darker the cell, the more it wins.
            </Popover.Description>
            <table className="mt-3 w-full border-separate border-spacing-1 text-xs">
              <thead>
                <tr>
                  <th />
                  {layers.map((l) => (
                    <th key={scopeKey(l)} className="pb-1 align-bottom font-normal">
                      <ScopeBadge
                        scope={l}
                        {...(l.site !== SHARED && l.locale === ALL_LOCALES ? { label: draft.sites[l.site]?.name ?? l.site } : {})}
                      />
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {LISTS_BY_PRIORITY.map(({ kind, title }, row) => (
                  <tr key={kind}>
                    <th className="pr-1 text-left font-medium whitespace-nowrap">{title}</th>
                    {layers.map((l, col) => {
                      // The list type decides first: Terminology from any layer beats Do not translate from any layer.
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
              <b className="font-medium text-kumo-default">Example:</b> API is on Do not translate in Global, but de-DE Terminology says
              “die API”. Terminology is lower in the grid, so German pages use “die API”.
            </p>
          </Popover.Popup>
        </Popover.Positioner>
      </Popover.Portal>
    </Popover.Root>
  );
}
