import { Input } from "@cloudflare/kumo";
import type { ReactNode } from "react";

import { MIN_TIMEOUT_MS, type ModelSettingLimits } from "../../../contracts.js";
import { InfoLabel } from "../PageHeader/PageHeader.js";

type TimeoutKey = "timeoutMs" | "firstTokenTimeoutMs" | "idleTimeoutMs";

/** The settings besides the output token limit; `null` keeps the layer below. */
export interface ModelSettingInputValues {
  temperature: number | null;
  timeoutMs: number | null;
  firstTokenTimeoutMs: number | null;
  idleTimeoutMs: number | null;
}

/** What an empty field means, shown as the placeholder. */
export interface ModelSettingInputDefaults {
  temperature: number | null;
  timeoutMs: number;
  firstTokenTimeoutMs: number;
  idleTimeoutMs: number;
}

const TIMEOUT_FIELDS: ReadonlyArray<{ key: TimeoutKey; label: string; info: string }> = [
  { key: "timeoutMs", label: "Reply timeout (ms)", info: "How long to wait for one model reply before the attempt fails and is retried." },
  {
    key: "firstTokenTimeoutMs",
    label: "First token timeout (ms)",
    info: "For a streamed reply: how long to wait for the first token before the attempt fails.",
  },
  {
    key: "idleTimeoutMs",
    label: "Idle timeout (ms)",
    info: "For a streamed reply: how long the model may go quiet between tokens before the attempt fails.",
  },
];

function parsed(text: string): number | null {
  const trimmed = text.trim();
  return trimmed.length === 0 ? null : Number(trimmed);
}

/** Why `temperature` can't be used, or `undefined`. */
export function temperatureError(temperature: number | null | undefined, limits: ModelSettingLimits): string | undefined {
  if (temperature === null || temperature === undefined) return undefined;
  if (!Number.isFinite(temperature) || temperature < 0 || temperature > limits.temperature) {
    return `Enter a number from 0 to ${limits.temperature}, or leave it empty.`;
  }
  return undefined;
}

/** Why a timeout can't be used, or `undefined`. */
export function timeoutError(timeout: number | null | undefined, limit: number): string | undefined {
  if (timeout === null || timeout === undefined) return undefined;
  if (!Number.isInteger(timeout) || timeout < MIN_TIMEOUT_MS || timeout > limit) {
    return `Enter a whole number from ${MIN_TIMEOUT_MS.toLocaleString()} to ${limit.toLocaleString()}, or leave it empty.`;
  }
  return undefined;
}

/** The first problem in `values`, or `undefined` when every one is empty or inside the limits. */
export function modelSettingInputsError(
  values: { [Key in keyof ModelSettingInputValues]?: number | null | undefined },
  limits: ModelSettingLimits,
): string | undefined {
  return (
    temperatureError(values.temperature, limits) ??
    timeoutError(values.timeoutMs, limits.timeoutMs) ??
    timeoutError(values.firstTokenTimeoutMs, limits.firstTokenTimeoutMs) ??
    timeoutError(values.idleTimeoutMs, limits.idleTimeoutMs)
  );
}

/** Temperature and the three timeouts, each an optional override of the layer below, within the deployment's limits. */
export function ModelSettingInputs({
  value,
  defaults,
  limits,
  disabled,
  onChange,
}: {
  value: ModelSettingInputValues;
  defaults: ModelSettingInputDefaults;
  limits: ModelSettingLimits;
  disabled: boolean;
  onChange(update: Partial<ModelSettingInputValues>): void;
}): ReactNode {
  const temperatureProblem = temperatureError(value.temperature, limits);
  return (
    <>
      <Input
        label={
          <InfoLabel
            label="Temperature"
            info={`How varied the wording is: lower is steadier. 0–${limits.temperature}, and some models don't take one. Empty leaves it to the model unless the deployment sets one.`}
          />
        }
        aria-label="Temperature"
        type="number"
        min={0}
        max={limits.temperature}
        step={0.1}
        placeholder={defaults.temperature === null ? "Model default" : `Default (${defaults.temperature})`}
        value={value.temperature?.toString() ?? ""}
        disabled={disabled}
        {...(temperatureProblem === undefined ? {} : { error: temperatureProblem })}
        onChange={(event) => onChange({ temperature: parsed(event.target.value) })}
      />
      {TIMEOUT_FIELDS.map(({ key, label, info }) => {
        const problem = timeoutError(value[key], limits[key]);
        return (
          <Input
            key={key}
            label={<InfoLabel label={label} info={info} />}
            aria-label={label}
            type="number"
            min={MIN_TIMEOUT_MS}
            max={limits[key]}
            step={1000}
            placeholder={`Default (${defaults[key].toLocaleString()})`}
            value={value[key]?.toString() ?? ""}
            disabled={disabled}
            {...(problem === undefined ? {} : { error: problem })}
            onChange={(event) => onChange({ [key]: parsed(event.target.value) })}
          />
        );
      })}
    </>
  );
}
