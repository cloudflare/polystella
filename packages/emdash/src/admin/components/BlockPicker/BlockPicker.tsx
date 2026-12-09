import { Button, Checkbox, Popover } from "@cloudflare/kumo";
import { CaretDownIcon } from "@phosphor-icons/react";
import { useId, type ReactNode } from "react";

import type { ContentBlockSummary } from "../../../contracts.js";
import { caretChipStyle, mutedStyle, rowStyle, SWITCH_ON_CLASS } from "../../styles.js";

/** The caret half of a selected block field's chip, opening its blocks. Unticking the last one turns the field off. */
export function BlockPicker({
  fieldLabel,
  blocks,
  picked,
  disabled,
  onChange,
}: {
  fieldLabel: string;
  blocks: readonly ContentBlockSummary[];
  picked: readonly string[];
  disabled: boolean;
  onChange(keys: string[]): void;
}): ReactNode {
  const titleId = useId();
  const all = blocks.map(({ key }) => key);
  return (
    <Popover.Root>
      <Popover.Trigger
        disabled={disabled}
        aria-label={`${fieldLabel} blocks`}
        className={SWITCH_ON_CLASS}
        style={{ ...caretChipStyle, ...(disabled ? { cursor: "not-allowed", opacity: 0.5 } : {}) }}
      >
        <CaretDownIcon size={12} aria-hidden="true" />
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Positioner align="start">
          <Popover.Popup aria-labelledby={titleId} style={{ maxWidth: 360, minWidth: 260 }}>
            <div style={{ display: "grid", gap: 10 }}>
              <div style={{ ...rowStyle, gap: 8, justifyContent: "space-between" }}>
                <strong id={titleId}>{fieldLabel} blocks</strong>
                <span style={{ display: "inline-flex", gap: 4 }}>
                  <Button size="sm" variant="ghost" disabled={disabled || picked.length === all.length} onClick={() => onChange(all)}>
                    All
                  </Button>
                  <Button size="sm" variant="ghost" disabled={disabled || picked.length === 0} onClick={() => onChange([])}>
                    None
                  </Button>
                </span>
              </div>
              <div style={{ maxHeight: 320, overflowY: "auto" }}>
                <Checkbox.Group value={[...picked]} allValues={all} disabled={disabled} onValueChange={onChange}>
                  {blocks.map((block) => (
                    <Checkbox.Item key={block.key} value={block.key} label={blockLabel(block)} />
                  ))}
                </Checkbox.Group>
              </div>
              <small style={mutedStyle}>
                Blocks you don't pick keep their current translation. Blocks without text are copied as they are.
              </small>
            </div>
          </Popover.Popup>
        </Popover.Positioner>
      </Popover.Portal>
    </Popover.Root>
  );
}

function blockLabel(block: ContentBlockSummary): string {
  return `${block.type}${block.preview === "" ? " (no text)" : `: ${block.preview}`}${block.isNew ? " · new" : ""}`;
}
