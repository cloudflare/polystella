import type { MessageSyntax } from "../../../src/catalog/index.js";

/** One catalog message and a candidate translation of it. */
export interface PlaceholderCase {
  source: string;
  translation: string;
  targetLocale: string;
  syntax: MessageSyntax;
}

const polystella = (source: string, translation: string, targetLocale = "pt-PT"): PlaceholderCase => ({
  source,
  translation,
  targetLocale,
  syntax: "polystella",
});

/** Translations that keep or break placeholders, by what they do. */
export const PLACEHOLDER_CASES = {
  kept: polystella("Welcome back, {{name}}", "Bem-vindo de volta, {{name}}"),
  reordered: polystella("From {{start}} to {{end}}", "Até {{end}}, desde {{start}}"),
  renamed: polystella("Welcome back, {{name}}", "Bem-vindo de volta, {{nome}}"),
  lost: polystella("Welcome back, {{name}}", "Bem-vindo de volta"),
  extra: polystella("Your basket", "O seu cesto ({{count}})"),
  repeatedOnce: polystella("{{title}} is ready. Open {{title}}?", "{{title}} está pronto. Abrir?"),
  lostIcu: { source: "Welcome back, {name}", translation: "Bem-vindo de volta", targetLocale: "pt-PT", syntax: "icu" },
  pluralMissingCategories: polystella(
    "{{count, plural, one {# book} other {# books}}}",
    "{{count, plural, one {# książka} other {# książek}}}",
    "pl",
  ),
  pluralUnusedCategory: polystella("{{count, plural, one {# book} other {# books}}}", "{{count, plural, one {#冊} other {#冊}}}", "ja"),
  pluralLostExact: polystella(
    "{{count, plural, =0 {No books} one {# book} other {# books}}}",
    "{{count, plural, one {# livro} other {# livros}}}",
  ),
  selectChangedKeys: polystella(
    "{{format, select, paper {Paperback} other {Ebook}}}",
    "{{format, select, papel {Brochado} other {Livro digital}}}",
  ),
  percentLost: polystella("Hello %{name}", "Olá"),
  percentRenamed: polystella("Hello %{name}", "Olá %{nome}"),
  componentLost: polystella("Read the <0>guide</0> first", "Leia primeiro o guia"),
  componentMisnested: polystella("Read <0>the <1>guide</1></0>", "Leia <0>o <1>guia</0></1>"),
} satisfies Record<string, PlaceholderCase>;
