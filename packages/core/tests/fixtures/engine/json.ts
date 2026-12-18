/**
 * A nested JSON document holding data, not catalog messages: arrays, mixed primitives, an empty string,
 * a literal key containing a dot next to a nested path spelled the same way, and an object shaped like
 * a message with its own hint.
 */
export const BOOKSHOP_DOCUMENT = {
  title: "Spring catalogue",
  slug: "spring-catalogue",
  pages: 48,
  featured: true,
  discontinued: null,
  sections: [
    { heading: "Poetry", blurb: "Short verses for long evenings." },
    { heading: "Maps", blurb: "" },
  ],
  tags: ["new", "signed", 2026],
  "shipping.note": "Ships in two days.",
  shipping: { note: "Free delivery over 30 euros." },
  preview: { text: "Open", _context: "Button that opens a sample chapter, not a shop status." },
};

export const BOOKSHOP_DOCUMENT_SOURCE = JSON.stringify(BOOKSHOP_DOCUMENT);

export const BOOKSHOP_DOCUMENT_PATH = "data/catalogue.json";

/** Key paths to translate in `BOOKSHOP_DOCUMENT`, non-string values included on purpose. */
export const BOOKSHOP_DOCUMENT_FIELDS = [
  "title",
  "pages",
  "featured",
  "discontinued",
  "sections[*].heading",
  "sections[*].blurb",
  "tags[*]",
  "shipping.note",
  "preview.text",
];

/** A document whose root is an array of mixed values. */
export const ROOT_ARRAY_SOURCE = JSON.stringify(["Open", "Closed", 3, null]);

/** A document whose root is one string. */
export const ROOT_STRING_SOURCE = JSON.stringify("Welcome to the bookshop");
