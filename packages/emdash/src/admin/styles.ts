import type { CSSProperties } from "react";

export const pageStyle: CSSProperties = { margin: "0 auto", maxWidth: 1280, padding: "32px 24px 64px" };
export const titleStyle: CSSProperties = { fontSize: 24 };
export const pageTitleStyle: CSSProperties = { fontSize: 17, fontWeight: 600, margin: "0 0 4px" };
export const sectionHeaderStyle: CSSProperties = { display: "grid", gap: 4, paddingBottom: 8 };
export const sectionTitleStyle: CSSProperties = { fontSize: 30, lineHeight: 1.2, margin: 0 };
export const subheadingStyle: CSSProperties = { alignItems: "center", display: "flex", fontSize: 18, gap: 6, margin: "24px 0 0" };
export const tabLabelStyle: CSSProperties = { fontSize: 16 };
export const sectionStyle: CSSProperties = { display: "grid", gap: 20, marginTop: 24 };
export const cardStyle: CSSProperties = { padding: 20 };
export const stackStyle: CSSProperties = { display: "grid", gap: 12 };
export const rowStyle: CSSProperties = { alignItems: "center", display: "flex", flexWrap: "wrap", gap: 12 };
export const inputStyle: CSSProperties = { width: "100%" };
export const mutedStyle: CSSProperties = { opacity: 0.7 };
export const codeStyle: CSSProperties = { margin: 0, overflowX: "auto", whiteSpace: "pre-wrap" };
// The classes Kumo's Switch uses for its checked track, so a selected chip matches a switched-on Switch in both modes.
export const SWITCH_ON_CLASS = "bg-blue-500 text-white dark:bg-blue-600";
// The caret half of a split field chip. Stretches to the chip's height beside it, so the caret stays centred whatever the chip's size.
export const caretChipStyle: CSSProperties = {
  alignItems: "center",
  border: "1px solid transparent",
  borderEndEndRadius: 999,
  borderEndStartRadius: 0,
  borderInlineStart: "1px solid rgb(255 255 255 / 0.35)",
  borderStartEndRadius: 999,
  borderStartStartRadius: 0,
  cursor: "pointer",
  display: "inline-flex",
  gap: 4,
  paddingInline: "7px 9px",
};
