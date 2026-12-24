import { Button, Input } from "@cloudflare/kumo";
import { useRef, useState } from "react";
import { ALL_LOCALES, ALL_SOURCES, type DeploymentModel, type ModelCatalog, SHARED, canPublish, modelLabel } from "../../../src/index.js";
import {
  PRICE_HINT,
  type PriceForm,
  type PriceOrigin,
  priceFieldProblem,
  priceFormOf,
  priceOfForm,
  priceOriginText,
  priceText,
  refetchText,
} from "../models";
import { useStore } from "../state";
import { messageOf } from "../sync";
import { Card, SectionHeader } from "../ui";

/** Every model's price for the whole installation, whichever layer is selected above. */
export function ListPrices({ catalog }: { catalog: ModelCatalog }) {
  const { server, aside } = useStore();
  const { from, refetchable } = server.modelPrices;
  const mayEdit = canPublish(server.me.grants, { project: SHARED, source: ALL_SOURCES, locale: ALL_LOCALES }, server.retiredSources);
  const [editing, setEditing] = useState<string | null>(null);
  const [reading, setReading] = useState(false);
  const [message, setMessage] = useState("");

  const refetch = async () => {
    if (reading) return;
    setReading(true);
    setMessage("Reading prices…");
    setMessage(await aside<{ failed: string[] }>("/api/model-prices/refresh", {}).then(({ failed }) => refetchText(failed), messageOf));
    setReading(false);
  };

  return (
    <Card>
      <SectionHeader
        title="List prices"
        sub="US dollars per million tokens, for the whole installation. They only feed cost estimates."
        actions={
          mayEdit && refetchable ? (
            // Not `disabled`, which would drop the keyboard focus, nor `loading`, whose spinner is announced as a second status.
            <Button size="sm" aria-disabled={reading} onClick={() => void refetch()}>
              {reading ? "Reading prices…" : "Update prices now"}
            </Button>
          ) : null
        }
      />
      {/* Always there, because a screen reader only announces changes inside a region it already knows. */}
      <p role="status" className="mt-1 min-h-5 text-sm">
        {message}
      </p>
      <ul className="flex flex-col">
        {catalog.available.map((model) => (
          <ModelRow
            key={model.id}
            model={model}
            name={modelLabel(catalog, model.id)}
            origin={from.find((p) => p.model === model.id)}
            mayEdit={mayEdit}
            open={mayEdit && editing === model.id}
            onOpen={(open) => setEditing(open ? model.id : null)}
            onMessage={setMessage}
          />
        ))}
      </ul>
    </Card>
  );
}

function ModelRow({
  model,
  name,
  origin,
  mayEdit,
  open,
  onOpen,
  onMessage,
}: {
  model: DeploymentModel;
  name: string;
  origin: PriceOrigin | undefined;
  mayEdit: boolean;
  open: boolean;
  onOpen: (open: boolean) => void;
  onMessage: (message: string) => void;
}) {
  const editButton = useRef<HTMLButtonElement>(null);
  const close = () => {
    onOpen(false);
    editButton.current?.focus();
  };
  return (
    <li className="border-t border-kumo-hairline py-2 text-sm first:border-t-0">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <div className="min-w-0 flex-1 basis-56">
          <div className="font-medium break-words">{name}</div>
          <div className="text-xs text-kumo-subtle">
            {origin ? `${priceText(model.price)} · ${priceOriginText(origin)}` : "No price, so no cost estimate"}
          </div>
        </div>
        {mayEdit ? (
          <Button
            ref={editButton}
            size="sm"
            aria-label={`${origin ? "Change" : "Set"} the price of ${name}`}
            aria-expanded={open}
            onClick={() => onOpen(!open)}
          >
            {origin ? "Change" : "Set price"}
          </Button>
        ) : null}
      </div>
      {open ? <PriceEditor model={model} name={name} entered={origin?.source === "screen"} onClose={close} onMessage={onMessage} /> : null}
    </li>
  );
}

function PriceEditor({
  model,
  name,
  entered,
  onClose,
  onMessage,
}: {
  model: DeploymentModel;
  name: string;
  entered: boolean;
  onClose: () => void;
  onMessage: (message: string) => void;
}) {
  const { act } = useStore();
  const formElement = useRef<HTMLFormElement>(null);
  const [form, setForm] = useState<PriceForm>(() => priceFormOf(model.price));
  const [busy, setBusy] = useState(false);
  const price = priceOfForm(form);
  const unchanged = entered && JSON.stringify(price) === JSON.stringify(priceOfForm(priceFormOf(model.price)));

  const send = async (next: typeof price) => {
    if (busy) return;
    setBusy(true);
    const saved = await act("/api/model-prices", { model: model.id, price: next });
    setBusy(false);
    onMessage(saved ? `${next ? "Saved" : "Removed"} the price of ${name}.` : `Couldn't save the price of ${name}.`);
    // Another model's form may be open by now, and closing it would drop what was typed there.
    if (saved && formElement.current) onClose();
  };
  const field = (key: keyof PriceForm, label: string, hint: string, first = false) => {
    const problem = priceFieldProblem(form[key]);
    return (
      <Input
        size="sm"
        label={label}
        inputMode="decimal"
        autoComplete="off"
        autoFocus={first}
        value={form[key]}
        onChange={(e) => setForm({ ...form, [key]: e.target.value })}
        aria-invalid={problem !== undefined}
        {...(problem ? { error: problem } : { description: hint })}
      />
    );
  };

  return (
    <form
      ref={formElement}
      aria-label={`Price of ${name}`}
      className="mt-2 flex flex-col gap-3 rounded-lg p-3 ring ring-kumo-hairline"
      onSubmit={(e) => {
        e.preventDefault();
        if (price && !unchanged) void send(price);
      }}
      onKeyDown={(e) => {
        if (e.key === "Escape") onClose();
      }}
    >
      <div className="grid gap-3 sm:grid-cols-3">
        {field("inputPerMillion", "Input", PRICE_HINT, true)}
        {field("outputPerMillion", "Output", PRICE_HINT)}
        {field("cachedInputPerMillion", "Cached input (optional)", "Empty: same as input")}
      </div>
      <p className="text-xs text-kumo-subtle">0 means free. A price set here wins over every other source.</p>
      <div className="flex flex-wrap items-center gap-2">
        <Button type="submit" size="sm" variant="primary" disabled={!price || unchanged}>
          Save
        </Button>
        <Button size="sm" variant="ghost" onClick={onClose}>
          Cancel
        </Button>
        {entered ? (
          <Button size="sm" variant="ghost" onClick={() => void send(null)}>
            Remove this price
          </Button>
        ) : null}
      </div>
    </form>
  );
}
