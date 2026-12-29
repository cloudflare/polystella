import { Badge, Banner, Button, Checkbox, Input, Select, Switch } from "@cloudflare/kumo";
import { ArrowDownIcon, ArrowUpIcon, WarningCircleIcon, XIcon } from "@phosphor-icons/react";
import { useState } from "react";
import {
  ALL_LOCALES,
  ALL_SOURCES,
  MODEL_LIMIT_KEYS,
  MODEL_SETTING_NAMES,
  type ModelCatalog,
  SHARED,
  type Scope,
  canPublish,
  chainText,
  checkModelSettingsEdit,
  describeBreak,
  effectiveModelSettings,
  ignoredSettings,
  isTimeout,
  layerName,
  layersFor,
  liveLayer,
  modelLabel,
  modelSettingsBreaks,
  modelSettingsIndex,
  modelSettingsSummary,
  modelViews,
  sameScope,
  scopeKey,
  settingText,
  shownBreaks,
} from "../../../src/index.js";
import { languageName } from "../describe";
import { type ModelSettingsForm, formOf, ignoredWarnings, move, priceText, settingsOf, unpickableRows } from "../models";
import { useStore } from "../state";
import { Card, SectionHeader } from "../ui";
import { ListPrices } from "./ListPrices";

export function Models() {
  const { server, draft, view, act } = useStore();
  const catalog = server.models;
  const [details, setDetails] = useState(false);
  if (!catalog) return null;
  const ws = server.workspace;
  const rows = server.modelSettings;
  const breaks = modelSettingsBreaks(catalog, ws, rows);
  const index = modelSettingsIndex(rows);
  const ignored = ignoredWarnings(catalog, ws, rows);
  const unpickable = unpickableRows(draft, server.sourcesWithEntries, rows);
  const views = modelViews(ws).filter(
    (v) =>
      (view.project === SHARED || v.project === view.project) &&
      (view.source === ALL_SOURCES || v.source === view.source) &&
      (view.locale === ALL_LOCALES || v.locale === view.locale),
  );
  const severalSources = (project: string) => (ws.projects[project]?.sources.length ?? 0) > 1;

  return (
    <div className="flex flex-col gap-3">
      {breaks.length > 0 ? (
        <Banner
          variant="error"
          icon={<WarningCircleIcon />}
          title="Some translations would fail"
          description={
            <ul className="list-disc pl-4">
              {shownBreaks(breaks).map((b, i) => (
                <li key={i}>{describeBreak(catalog, ws, b)}</li>
              ))}
            </ul>
          }
        />
      ) : null}
      {ignored.length > 0 ? (
        <Banner
          variant="alert"
          icon={<WarningCircleIcon />}
          title="Some settings are above this installation's limits"
          description={
            <ul className="list-disc pl-4">
              {ignored.map((text) => (
                <li key={text}>{text}</li>
              ))}
            </ul>
          }
        />
      ) : null}
      <Card>
        <SectionHeader
          title="Models used"
          sub="The first model translates; the others take over when it fails. Changes apply at once, without a release."
          actions={<Switch size="sm" label="Show details" checked={details} onCheckedChange={setDetails} />}
        />
        <div className="mt-3 flex flex-col">
          {views.map((v) => {
            const effective = effectiveModelSettings(catalog, index, v);
            const broken = breaks.filter((b) => sameScope(b.view, v));
            const prefix = [
              view.project === SHARED ? ws.projects[v.project]?.name : null,
              severalSources(v.project) ? ws.projects[v.project]?.sources.find((s) => s.id === v.source)?.name : null,
            ]
              .filter(Boolean)
              .join(" · ");
            return (
              <div key={`${v.project}:${v.source}:${v.locale}`} className="border-t border-kumo-hairline py-2 text-sm first:border-t-0">
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="font-medium">
                    {prefix ? `${prefix} · ` : ""}
                    {languageName(v.locale)}:
                  </span>
                  <span>{chainText(catalog, effective.chain) || "no model"}</span>
                  {broken.length > 0 ? <Badge variant="red">Fails</Badge> : null}
                </div>
                <Prices catalog={catalog} models={effective.chain} />
                {details ? (
                  <p className="mt-1 text-xs text-kumo-subtle">
                    {[
                      `Chain ${effective.chainFrom ? `from ${layerName(ws, effective.chainFrom)}` : "not set: the first allowed model"}`,
                      `Allowed: ${effective.allowed.map((id) => modelLabel(catalog, id)).join(", ") || "none"}`,
                      ...MODEL_LIMIT_KEYS.flatMap((key) => {
                        const value = effective.values[key];
                        return value
                          ? [`${MODEL_SETTING_NAMES[key]} ${settingText(key, value.value)} from ${layerName(ws, value.from)}`]
                          : [];
                      }),
                    ].join(" · ")}
                  </p>
                ) : null}
              </div>
            );
          })}
          {views.length === 0 ? <p className="text-sm text-kumo-subtle">No published project uses this selection yet.</p> : null}
        </div>
      </Card>
      {unpickable.length > 0 ? (
        <Card>
          <SectionHeader
            title="Other stored settings"
            sub="These layers can't be picked above, but their settings stay stored. Reset them here."
          />
          <div className="mt-2 flex flex-col">
            {unpickable.map((r) => (
              <div
                key={scopeKey(r.scope)}
                className="flex flex-wrap items-center gap-x-2 gap-y-1 border-t border-kumo-hairline py-2 text-sm first:border-t-0"
              >
                <span className="font-medium">{layerName(ws, r.scope)}:</span>
                <span className="min-w-0 grow basis-48">{modelSettingsSummary(catalog, r.settings) || "Inherits everything"}</span>
                <Button
                  size="sm"
                  disabled={!canPublish(server.me.grants, r.scope, server.retiredSources)}
                  onClick={() => void act("/api/model-settings", { scope: r.scope, settings: null, revision: r.revision })}
                >
                  Reset to inherited
                </Button>
              </div>
            ))}
          </div>
        </Card>
      ) : null}
      <LayerSettings
        key={`${view.project}:${view.source}:${view.locale}:${rows.find((r) => sameScope(r.scope, view))?.revision ?? 0}`}
        catalog={catalog}
        details={details}
      />
      <ListPrices catalog={catalog} />
    </div>
  );
}

function Prices({ catalog, models }: { catalog: ModelCatalog; models: string[] }) {
  const priced = models.flatMap((id) => {
    const text = priceText(catalog.available.find((m) => m.id === id)?.price);
    return text ? [`${modelLabel(catalog, id)}: ${text}`] : [];
  });
  return priced.length > 0 ? <p className="text-xs text-kumo-subtle">List price · {priced.join("; ")}</p> : null;
}

/** The form for the layer the pickers select, with a live preview of what saving would break. */
function LayerSettings({ catalog, details }: { catalog: ModelCatalog; details: boolean }) {
  const { server, view, act } = useStore();
  const ws = server.workspace;
  const rows = server.modelSettings;
  const current = rows.find((r) => sameScope(r.scope, view));
  const [form, setForm] = useState<ModelSettingsForm>(() => formOf(current?.settings));
  const others = rows.filter((r) => !sameScope(r.scope, view));
  const name = layerName(ws, view);
  const mayEdit = canPublish(server.me.grants, view, server.retiredSources);
  const reset = () => void act("/api/model-settings", { scope: view, settings: null, revision: current?.revision ?? 0 });
  if (!liveLayer(ws, view)) {
    return (
      <Card>
        <SectionHeader
          title={`Settings for ${name}`}
          sub={
            current
              ? "This layer isn't published any more, so its stored settings can only be reset."
              : "Publish this project, source or locale first; model settings apply to what's published."
          }
          actions={
            current ? (
              <Button size="sm" disabled={!mayEdit} onClick={reset}>
                Reset to inherited
              </Button>
            ) : null
          }
        />
        {current ? (
          <p className="mt-3 text-sm">Stored: {modelSettingsSummary(catalog, current.settings) || "Inherits everything"}</p>
        ) : null}
      </Card>
    );
  }
  const below = effectiveModelSettings(catalog, others, view);
  const parsed = settingsOf(form, catalog.limits);
  const settings = "settings" in parsed ? parsed.settings : null;
  const check = settings ? checkModelSettingsEdit(catalog, ws, rows, view, settings) : null;
  const ownAllowed = form.allowed ? form.allowed.filter((id) => below.allowed.includes(id)) : below.allowed;
  // Stored ids no longer allowed below stay listed, so they can be unticked.
  const allowedChoices = [...below.allowed, ...(form.allowed ?? []).filter((id) => !below.allowed.includes(id))];
  const blockers = [
    ...("error" in parsed ? [parsed.error] : []),
    ...(check?.problems ?? []),
    ...(check ? shownBreaks(check.breaks).map((b) => describeBreak(catalog, ws, b, view)) : []),
  ];
  const changed = JSON.stringify(settings) !== JSON.stringify(current?.settings ?? {});
  const inherited = (key: (typeof MODEL_LIMIT_KEYS)[number]) => {
    const value = below.values[key];
    return value ? `Inherited: ${settingText(key, value.value)} from ${layerName(ws, value.from)}` : "Inherited: PolyStella's default";
  };
  const save = () => void act("/api/model-settings", { scope: view, settings, revision: current?.revision ?? 0 });
  const ignored = current ? ignoredSettings(catalog, current.settings) : [];

  return (
    <Card>
      <SectionHeader
        title={`Settings for ${name}`}
        sub={
          mayEdit
            ? "Applies right away to every project, source and locale that inherits this layer."
            : "You need publish rights on this layer to change it."
        }
        actions={
          <>
            {current ? (
              <Button size="sm" disabled={!mayEdit} onClick={reset}>
                Reset to inherited
              </Button>
            ) : null}
            <Button size="sm" variant="primary" disabled={!mayEdit || !changed || blockers.length > 0} onClick={save}>
              Save
            </Button>
          </>
        }
      />
      {ignored.length > 0 ? (
        <Banner
          className="mt-3"
          variant="alert"
          icon={<WarningCircleIcon />}
          title="Above this installation's limits"
          description={`${ignored.map((key) => MODEL_SETTING_NAMES[key]).join(", ")} on this layer is above the limit, so the next layer's value applies. Change or clear it.`}
        />
      ) : null}
      <fieldset disabled={!mayEdit} className="mt-3 flex flex-col gap-4">
        <div>
          <Checkbox
            label="Set the chain here"
            checked={form.chain !== null}
            onCheckedChange={(on) => setForm({ ...form, chain: on ? [...below.chain] : null })}
          />
          {form.chain === null ? (
            <p className="mt-1 text-sm text-kumo-subtle">
              Inherited: {chainText(catalog, below.chain) || "no model"}
              {details ? ` · ${below.chainFrom ? `from ${layerName(ws, below.chainFrom)}` : "the first allowed model"}` : ""}
            </p>
          ) : (
            <ChainEditor catalog={catalog} chain={form.chain} allowed={ownAllowed} onChange={(chain) => setForm({ ...form, chain })} />
          )}
        </div>
        <div>
          <Checkbox
            label="Narrow the allowed models here"
            checked={form.allowed !== null}
            onCheckedChange={(on) => setForm({ ...form, allowed: on ? [...below.allowed] : null })}
          />
          {form.allowed === null ? (
            <p className="mt-1 text-sm text-kumo-subtle">
              Inherited: {below.allowed.map((id) => modelLabel(catalog, id)).join(", ") || "none"}
            </p>
          ) : (
            <div className="mt-1 flex flex-wrap gap-x-3 gap-y-1 text-sm">
              {allowedChoices.map((id) => (
                <Checkbox
                  key={id}
                  label={below.allowed.includes(id) ? modelLabel(catalog, id) : `${modelLabel(catalog, id)} (no longer available)`}
                  checked={form.allowed?.includes(id) ?? false}
                  onCheckedChange={(on) =>
                    setForm({ ...form, allowed: allowedChoices.filter((m) => (m === id ? on : (form.allowed ?? []).includes(m))) })
                  }
                />
              ))}
            </div>
          )}
        </div>
        <div className="grid gap-3 sm:grid-cols-2">
          {MODEL_LIMIT_KEYS.map((key) => (
            <div key={key} className="flex flex-col gap-1">
              <Input
                size="sm"
                label={`${MODEL_SETTING_NAMES[key]}${isTimeout(key) ? " (seconds)" : ""}`}
                inputMode="decimal"
                placeholder={inherited(key)}
                disabled={key === "temperature" && form.noTemperature}
                value={form.fields[key]}
                onChange={(e) => setForm({ ...form, fields: { ...form.fields, [key]: e.target.value } })}
              />
              {key === "temperature" ? (
                <Checkbox
                  label="Send no temperature (the model's default)"
                  checked={form.noTemperature}
                  onCheckedChange={(on) => setForm({ ...form, noTemperature: on })}
                />
              ) : null}
            </div>
          ))}
        </div>
      </fieldset>
      {mayEdit && changed && blockers.length > 0 ? (
        <Banner
          className="mt-3"
          variant="error"
          icon={<WarningCircleIcon />}
          title="Can't save this yet"
          description={
            <ul className="list-disc pl-4">
              {blockers.map((text) => (
                <li key={text}>{text}</li>
              ))}
            </ul>
          }
        />
      ) : null}
      {details ? (
        <p className="mt-3 text-xs text-kumo-subtle">
          Layers, strongest first:{" "}
          {layersFor(view)
            .map((layer: Scope) => layerName(ws, layer))
            .join(" → ")}{" "}
          → this installation
        </p>
      ) : null}
    </Card>
  );
}

function ChainEditor({
  catalog,
  chain,
  allowed,
  onChange,
}: {
  catalog: ModelCatalog;
  chain: string[];
  allowed: string[];
  onChange: (chain: string[]) => void;
}) {
  const addable = allowed.filter((id) => !chain.includes(id));
  return (
    <div className="mt-1 flex flex-col gap-1">
      {chain.map((id, i) => (
        <div key={id} className="flex items-center gap-2 text-sm">
          <span className="w-12 text-kumo-subtle">{i === 0 ? "First" : "Then"}</span>
          <span className="flex-1">{modelLabel(catalog, id)}</span>
          <Button
            size="sm"
            variant="ghost"
            shape="square"
            icon={<ArrowUpIcon />}
            aria-label={`Move ${id} up`}
            disabled={i === 0}
            onClick={() => onChange(move(chain, i, -1))}
          />
          <Button
            size="sm"
            variant="ghost"
            shape="square"
            icon={<ArrowDownIcon />}
            aria-label={`Move ${id} down`}
            disabled={i === chain.length - 1}
            onClick={() => onChange(move(chain, i, 1))}
          />
          <Button
            size="sm"
            variant="ghost"
            shape="square"
            icon={<XIcon />}
            aria-label={`Remove ${id}`}
            onClick={() => onChange(chain.filter((m) => m !== id))}
          />
        </div>
      ))}
      {addable.length > 0 ? (
        <Select
          aria-label="Add a model to the chain"
          size="sm"
          className="w-56"
          placeholder="Add a model…"
          items={Object.fromEntries(addable.map((id) => [id, modelLabel(catalog, id)]))}
          value={null}
          onValueChange={(v) => v && onChange([...chain, v])}
        />
      ) : null}
    </div>
  );
}
