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
  repeatedExtra: polystella("Open {{title}}", "Abrir {{title}} ({{title}})"),
  percentLost: polystella("Hello %{name}", "Olá"),
  percentRenamed: polystella("Hello %{name}", "Olá %{nome}"),
  percentExtra: polystella("Your basket", "O seu cesto (%{count})"),
  percentReordered: polystella("%{done} of %{total} saved", "Guardados: %{total}, concluídos: %{done}"),
  componentLost: polystella("Read the <0>guide</0> first", "Leia primeiro o guia"),
  componentMisnested: polystella("Read <0>the <1>guide</1></0>", "Leia <0>o <1>guia</0></1>"),
  componentRenumbered: polystella("Read the <0>guide</0> first", "Leia primeiro o <1>guia</1>"),
  componentUnclosed: polystella("Read the <0>guide</0> first", "Leia primeiro o <0>guia"),
  componentSelfClosingLost: polystella("Line one<1/>line two", "Linha um linha dois"),
  componentsReordered: polystella("<0>Save</0> or <1>discard</1> the draft<2/>", "<1>Descartar</1> ou <0>guardar</0> o rascunho<2/>"),
  pluralExtraCategories: polystella(
    "{{count, plural, one {<0>#</0> book by {{author}}} other {<0>#</0> books by {{author}}}}}",
    "{{count, plural, one {<0>#</0> książka autora {{author}}} few {<0>#</0> książki autora {{author}}} many {<0>#</0> książek autora {{author}}} other {<0>#</0> książki autora {{author}}}}}",
    "pl",
  ),
  prose: polystella("Use {braces}, 100% sure, when a < b and b > c", "Use {chavetas}, 100% certo, quando a < b e b > c"),
} satisfies Record<string, PlaceholderCase>;
