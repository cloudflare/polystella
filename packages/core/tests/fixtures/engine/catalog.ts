/** A nested source catalog where "Open" means two things: a button and a shop status. */
export const DUPLICATE_LABEL_CATALOG = {
  book: { actions: { open: "Open" } },
  shop: { status: { open: "Open" } },
  basket: { title: "Basket" },
};

/** Its `pt-PT` translations: the same source text needs a different translation per key. */
export const DUPLICATE_LABEL_TRANSLATIONS: Readonly<Record<string, string>> = {
  "book.actions.open": "Abrir",
  "shop.status.open": "Aberto",
  "basket.title": "Cesto",
};

/** Hints a caller would give for the ambiguous keys; Core has no field for them yet. */
export const DUPLICATE_LABEL_HINTS: Readonly<Record<string, string>> = {
  "book.actions.open": "Button that opens a sample chapter.",
  "shop.status.open": "Status: the shop is open right now.",
};

/** A catalog message written as a `text` plus `_context` object, the way some callers attach a hint. */
export const CONTEXTUAL_MESSAGE_CATALOG = {
  book: { open: { text: "Open", _context: "Button that opens a sample chapter." } },
};
