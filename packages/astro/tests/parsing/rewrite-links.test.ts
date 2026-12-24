import { describe, expect, it } from "vitest";
import { rewriteInternalLinks, rewriteUrlIfInternal, type RewriteInternalLinksOptions } from "../../src/parsing/rewrite-links.js";

const opts: RewriteInternalLinksOptions = {
  targetLocale: "pt-BR",
  locales: ["en-US", "pt-BR", "ja-JP"],
};

describe("rewriteUrlIfInternal", () => {
  it("rewrites a leading-slash absolute path to be locale-prefixed", () => {
    expect(rewriteUrlIfInternal("/foo", opts)).toBe("/pt-BR/foo");
    expect(rewriteUrlIfInternal("/foo/bar", opts)).toBe("/pt-BR/foo/bar");
  });

  it("rewrites a relative path with no leading slash", () => {
    expect(rewriteUrlIfInternal("foo", opts)).toBe("/pt-BR/foo");
    expect(rewriteUrlIfInternal("foo/bar", opts)).toBe("/pt-BR/foo/bar");
  });

  it("preserves a query string when rewriting", () => {
    expect(rewriteUrlIfInternal("/foo?ref=home", opts)).toBe("/pt-BR/foo?ref=home");
  });

  it("preserves a fragment when rewriting", () => {
    expect(rewriteUrlIfInternal("/foo#section", opts)).toBe("/pt-BR/foo#section");
  });

  it("preserves both query and fragment when rewriting", () => {
    expect(rewriteUrlIfInternal("/foo?ref=home#section", opts)).toBe("/pt-BR/foo?ref=home#section");
  });

  it("leaves http(s) URLs untouched", () => {
    expect(rewriteUrlIfInternal("https://example.com/foo", opts)).toBeNull();
    expect(rewriteUrlIfInternal("http://example.com/foo", opts)).toBeNull();
  });

  it("leaves protocol-relative URLs untouched", () => {
    // `//foo.com/bar` is the browser-native shorthand for "same scheme
    // as the page". External by definition.
    expect(rewriteUrlIfInternal("//example.com/foo", opts)).toBeNull();
  });

  it("leaves mailto:/tel: URLs untouched", () => {
    expect(rewriteUrlIfInternal("mailto:hi@example.com", opts)).toBeNull();
    expect(rewriteUrlIfInternal("tel:+15551234567", opts)).toBeNull();
  });

  it("leaves anchor-only URLs untouched", () => {
    expect(rewriteUrlIfInternal("#section", opts)).toBeNull();
  });

  it("leaves an empty URL untouched", () => {
    expect(rewriteUrlIfInternal("", opts)).toBeNull();
  });

  it("is idempotent for URLs already prefixed with the target locale", () => {
    expect(rewriteUrlIfInternal("/pt-BR/foo", opts)).toBeNull();
    expect(rewriteUrlIfInternal("/pt-BR", opts)).toBeNull();
  });

  it("is idempotent for URLs prefixed with any other declared locale", () => {
    // A re-translation pass running on a sibling locale's cached
    // bytes shouldn't accidentally produce `/pt-BR/ja-JP/foo`.
    expect(rewriteUrlIfInternal("/ja-JP/foo", opts)).toBeNull();
    expect(rewriteUrlIfInternal("/en-US/foo", opts)).toBeNull();
  });

  it("does NOT treat substrings of locale codes as already-prefixed", () => {
    // `/pt-BRX/foo` shares a prefix with `/pt-BR` but isn't actually
    // locale-prefixed. The matcher requires `/<locale>` followed by
    // either end-of-string or `/`, so this should still rewrite.
    expect(rewriteUrlIfInternal("/pt-BRX/foo", opts)).toBe("/pt-BR/pt-BRX/foo");
  });
});

describe("rewriteUrlIfInternal — noPrefixUrls", () => {
  // The fifth bailout: operator-declared internal paths that should
  // not be locale-prefixed. Runs after the existing external-URL,
  // anchor, idempotency, and locale-overlap bailouts; matches against
  // the URL path (with query/fragment stripped) via picomatch.

  it("leaves an exact-match path unprefixed", () => {
    expect(rewriteUrlIfInternal("/api-docs", { ...opts, noPrefixUrls: ["/api-docs"] })).toBeNull();
  });

  it("leaves descendants of a glob-matched path unprefixed", () => {
    const o = { ...opts, noPrefixUrls: ["/api-docs/**"] };
    expect(rewriteUrlIfInternal("/api-docs/intro", o)).toBeNull();
    expect(rewriteUrlIfInternal("/api-docs/v2/zones", o)).toBeNull();
  });

  it("does not match unrelated paths via the glob", () => {
    const o = { ...opts, noPrefixUrls: ["/api-docs/**"] };
    expect(rewriteUrlIfInternal("/blog", o)).toBe("/pt-BR/blog");
    // Sibling paths that share a prefix but not the directory.
    expect(rewriteUrlIfInternal("/api", o)).toBe("/pt-BR/api");
  });

  it("strips query / fragment before matching", () => {
    // A noPrefixUrls glob targets paths, not query strings — a `?ref=`
    // suffix shouldn't change whether the path matches.
    const o = { ...opts, noPrefixUrls: ["/api-docs"] };
    expect(rewriteUrlIfInternal("/api-docs?ref=home", o)).toBeNull();
    expect(rewriteUrlIfInternal("/api-docs#section", o)).toBeNull();
  });

  it("does not interfere with external-URL bailout", () => {
    // External URLs still bail out before noPrefixUrls is consulted,
    // so a glob like `/api-docs/**` doesn't accidentally affect
    // `https://...` URLs that happen to share path syntax.
    const o = { ...opts, noPrefixUrls: ["/api-docs/**"] };
    expect(rewriteUrlIfInternal("https://example.com/api-docs/x", o)).toBeNull();
  });

  it("supports multiple globs", () => {
    const o = { ...opts, noPrefixUrls: ["/api-docs", "/legal/*", "/keep"] };
    expect(rewriteUrlIfInternal("/api-docs", o)).toBeNull();
    expect(rewriteUrlIfInternal("/legal/privacy", o)).toBeNull();
    expect(rewriteUrlIfInternal("/keep", o)).toBeNull();
    expect(rewriteUrlIfInternal("/elsewhere", o)).toBe("/pt-BR/elsewhere");
  });

  it("treats an empty noPrefixUrls list as a no-op", () => {
    expect(rewriteUrlIfInternal("/api-docs", { ...opts, noPrefixUrls: [] })).toBe("/pt-BR/api-docs");
  });

  it("preserves rewriting for paths that fall outside any glob", () => {
    const o = { ...opts, noPrefixUrls: ["/api-docs/**"] };
    expect(rewriteUrlIfInternal("/publications/Davidson2018", o)).toBe("/pt-BR/publications/Davidson2018");
  });
});

describe("rewriteInternalLinks", () => {
  it("rewrites a single inline link inside a paragraph", () => {
    const input = "See [the docs](/docs/intro) for more.";
    const output = rewriteInternalLinks(input, opts);
    expect(output).toBe("See [the docs](/pt-BR/docs/intro) for more.");
  });

  it("rewrites multiple links in a single paragraph", () => {
    const input = "Read [intro](/intro) then [advanced](/advanced).";
    const output = rewriteInternalLinks(input, opts);
    expect(output).toBe("Read [intro](/pt-BR/intro) then [advanced](/pt-BR/advanced).");
  });

  it("preserves external links untouched alongside rewritten internal ones", () => {
    const input = "See [the spec](https://example.com/spec) and [the README](/readme).";
    const output = rewriteInternalLinks(input, opts);
    expect(output).toBe("See [the spec](https://example.com/spec) and [the README](/pt-BR/readme).");
  });

  it("preserves the markdown structure (headings, lists, blockquotes)", () => {
    const input = [
      "# Heading with a [link](/somewhere)",
      "",
      "- list with [item](/item)",
      "- and [another](/x)",
      "",
      "> quote with [a link](/q)",
      "",
    ].join("\n");
    const output = rewriteInternalLinks(input, opts);
    expect(output).toBe(
      [
        "# Heading with a [link](/pt-BR/somewhere)",
        "",
        "- list with [item](/pt-BR/item)",
        "- and [another](/pt-BR/x)",
        "",
        "> quote with [a link](/pt-BR/q)",
        "",
      ].join("\n"),
    );
  });

  it("does not touch URLs inside fenced code blocks", () => {
    // Code blocks are not link-bearing in mdast — the body is a single
    // `code` node. A regex-based rewriter would be tempted to rewrite
    // anything that LOOKS like a link inside the code; the AST-based
    // walker correctly ignores it.
    const input = ["Real link: [foo](/foo)", "", "```", "Not a link: [bar](/bar)", "```", ""].join("\n");
    const output = rewriteInternalLinks(input, opts);
    expect(output).toBe(["Real link: [foo](/pt-BR/foo)", "", "```", "Not a link: [bar](/bar)", "```", ""].join("\n"));
  });

  it("does not touch URLs inside inline code", () => {
    const input = "Use `[foo](/foo)` like this, but [bar](/bar) is real.";
    const output = rewriteInternalLinks(input, opts);
    expect(output).toBe("Use `[foo](/foo)` like this, but [bar](/pt-BR/bar) is real.");
  });

  it("leaves autolinks (`<https://...>`) untouched", () => {
    const input = "See <https://example.com/spec> for the spec.";
    const output = rewriteInternalLinks(input, opts);
    expect(output).toBe(input);
  });

  it("returns the input unchanged when there are no internal links", () => {
    const input = "Plain paragraph with no links.";
    const output = rewriteInternalLinks(input, opts);
    expect(output).toBe(input);
  });

  it("returns the input unchanged when every link is external", () => {
    const input = "Mixed [external](https://x.com) [mailto](mailto:a@b.c) [tel](tel:+1) [anchor](#s) links.";
    const output = rewriteInternalLinks(input, opts);
    expect(output).toBe(input);
  });

  it("is idempotent: a second pass produces the same output", () => {
    const input = "See [the docs](/docs) and [the spec](https://x.com/spec).";
    const once = rewriteInternalLinks(input, opts);
    const twice = rewriteInternalLinks(once, opts);
    expect(twice).toBe(once);
  });

  it("is idempotent across different target locales applied in sequence", () => {
    // pt-BR pass produces `/pt-BR/foo`. A subsequent ja-JP pass with
    // the same `locales` array must not turn that into
    // `/ja-JP/pt-BR/foo` — that's exactly the scenario the
    // already-prefixed guard exists for.
    const input = "See [docs](/docs).";
    const ptBR = rewriteInternalLinks(input, opts);
    expect(ptBR).toBe("See [docs](/pt-BR/docs).");
    const jaJP = rewriteInternalLinks(ptBR, {
      targetLocale: "ja-JP",
      locales: ["en-US", "pt-BR", "ja-JP"],
    });
    expect(jaJP).toBe(ptBR);
  });

  it("preserves a link's title attribute", () => {
    // Inline links may have an optional `"title"` after the URL. Only
    // the URL group should change.
    const input = 'See [the docs](/docs "The Manual") for more.';
    const output = rewriteInternalLinks(input, opts);
    expect(output).toBe('See [the docs](/pt-BR/docs "The Manual") for more.');
  });

  it("preserves frontmatter unchanged", () => {
    // Frontmatter is YAML, not markdown link syntax. Even if a value
    // happens to look like a URL, the rewriter shouldn't touch it.
    const input = ["---", 'title: "Hello"', "url: /not-a-link", "---", "", "Body with [real link](/real).", ""].join("\n");
    const output = rewriteInternalLinks(input, opts);
    expect(output).toBe(["---", 'title: "Hello"', "url: /not-a-link", "---", "", "Body with [real link](/pt-BR/real).", ""].join("\n"));
  });

  it("rewrites links inside tables", () => {
    const input = ["| Col | Link |", "| --- | ---- |", "| a   | [x](/x) |", ""].join("\n");
    const output = rewriteInternalLinks(input, opts);
    expect(output).toBe(["| Col | Link |", "| --- | ---- |", "| a   | [x](/pt-BR/x) |", ""].join("\n"));
  });

  it("honours noPrefixUrls for body inline links", () => {
    // Same exemption rules apply to body links as to standalone URL
    // values, because both go through `rewriteUrlIfInternal`.
    const input = "See [API docs](/api-docs) and [the blog](/blog).";
    const output = rewriteInternalLinks(input, { ...opts, noPrefixUrls: ["/api-docs"] });
    expect(output).toBe("See [API docs](/api-docs) and [the blog](/pt-BR/blog).");
  });
});

describe.each(["satteri", "remark"] as const)("rewriteInternalLinks — finding the address (%s)", (markdownParser) => {
  const parserOpts: RewriteInternalLinksOptions = { ...opts, targetLocale: "fr", locales: ["en", "fr"], markdownParser };

  it.each([
    ["an image as the text", "[![img](/i.png)](/docs/x)", "[![img](/i.png)](/fr/docs/x)"],
    ["an image and words", "[![img](/i.png) words](/docs/x)", "[![img](/i.png) words](/fr/docs/x)"],
    ["brackets in the text", "[a [b] c](/docs/x)", "[a [b] c](/fr/docs/x)"],
    ["brackets in code in the text", "[a `[b]` c](/docs/x)", "[a `[b]` c](/fr/docs/x)"],
    ["a link shape in code in the text", "[`](/no)`](/docs/x)", "[`](/no)`](/fr/docs/x)"],
    ["a link shape in HTML in the text", '[<b title="](/no)">](/docs/x)', '[<b title="](/no)">](/fr/docs/x)'],
    ["empty text", "[](/docs/x)", "[](/fr/docs/x)"],
    ["emphasis and code", "[**a** _b_ `c`](/docs/x)", "[**a** _b_ `c`](/fr/docs/x)"],
    ["angle brackets", "[g](</docs/a b>)", "[g](</fr/docs/a b>)"],
    ["spaces and a title", "[g]( \t/docs/x  'a ](/no)' )", "[g]( \t/fr/docs/x  'a ](/no)' )"],
    ["line breaks around the address", '[a\nb](\n/docs/x\n"t")', '[a\nb](\n/fr/docs/x\n"t")'],
    ["a line break in a blockquote", "> > [a\r\n> > ](\r\n> > /docs/x)", "> > [a\r\n> > ](\r\n> > /fr/docs/x)"],
    ["parentheses", '[a](/docs/x(1(2)) "t")', '[a](/fr/docs/x(1(2)) "t")'],
    ["escapes", "[a\\]](/docs/x\\)y\\ )", "[a\\]](/fr/docs/x\\)y\\ )"],
    [
      "non-ASCII and emoji before links",
      "😀😀 é [a](/docs/x) 日本 [![i](/i.png) w](/docs/y)",
      "😀😀 é [a](/fr/docs/x) 日本 [![i](/i.png) w](/fr/docs/y)",
    ],
    ["a hard break and tabs", "[a  \nb](/docs/x) [c\\\nd](\t/docs/y\t)", "[a  \nb](/fr/docs/x) [c\\\nd](\t/fr/docs/y\t)"],
    ["a reference image as the text", "[![a][r]](/docs/x)\n\n[r]: /i.png", "[![a][r]](/fr/docs/x)\n\n[r]: /i.png"],
    ["entities in the address", "[a](/docs/x&amp;y)", "[a](/fr/docs/x&amp;y)"],
    ["an image title and a link title", '[![a](/i.png "t")](/docs/x "u")', '[![a](/i.png "t")](/fr/docs/x "u")'],
    [
      "a CRLF table cell with an image as the text",
      "| a |\r\n| - |\r\n| [![i](/i.png)](/x) |\r\n",
      "| a |\r\n| - |\r\n| [![i](/i.png)](/fr/x) |\r\n",
    ],
    [
      "table cells",
      "| a | b |\n| - | - |\n|   [a \\| [b]](/x)   | [![i](/i.png)](/y)|\n",
      "| a | b |\n| - | - |\n|   [a \\| [b]](/fr/x)   | [![i](/i.png)](/fr/y)|\n",
    ],
    [
      "MDX content",
      'import C from "./c.astro";\n\n<C>\n\n[![i](/i.png)](/docs/x)\n\n</C>\n\n[a [b]](/y) {props.z}\n',
      'import C from "./c.astro";\n\n<C>\n\n[![i](/i.png)](/fr/docs/x)\n\n</C>\n\n[a [b]](/fr/y) {props.z}\n',
    ],
  ])("changes only the address: %s", (_name, input, expected) => {
    const output = rewriteInternalLinks(input, parserOpts);
    expect(output).toBe(expected);
    expect(rewriteInternalLinks(output, parserOpts)).toBe(output);
  });

  it.each([
    "![img](/i.png)",
    "[![img](/i.png)][r]\n\n[r]: /docs/x",
    "[![img](/i.png)](https://x.y/a)",
    "[![img](/i.png)](#s)",
    "[g](<https://x.y/a>)",
    "[g](<>) [h]()",
    '[g](<> "t")',
    "`[a](/docs/x)` and\n\n    [a](/docs/y)",
    "<https://x.y/a> www.x.y/(a) https://x.y/(a)",
  ])("leaves %j unchanged", (input) => {
    expect(rewriteInternalLinks(input, parserOpts)).toBe(input);
  });

  it("matches noPrefixUrls against the whole address", () => {
    const input = "[a](/docs/x(1)) [b](</docs/a b>)";
    expect(rewriteInternalLinks(input, { ...parserOpts, noPrefixUrls: ["/docs/x\\(1\\)", "/docs/a b"] })).toBe(input);
  });
});

describe("rewriteInternalLinks — files with a byte order mark", () => {
  // Parsers don't count the mark, so each link is read one character early. The URL still comes out whole.
  const document = [
    'import Card from "./card.astro";',
    "",
    "# [Heading](/h)",
    "",
    'See [docs](/docs) and [b](/b "t").',
    "",
    "| Link |",
    "| ---- |",
    "| [x](/x) |",
    "",
    "[![i](/i.png)](/image) [p](/docs/x(1)) [g](</docs/a b>)",
    "",
    "<Card>",
    "",
    "- [inside](/inside)",
    "",
    "</Card>",
    "",
  ].join("\n");

  it.each(["satteri", "remark"] as const)("rewrites the same links as without the mark (%s)", (markdownParser) => {
    const linkInFrontmatter = '---\ndescription: "[x](/x)"\n---\n[a](/a)\n';
    expect(rewriteInternalLinks(`\uFEFF${linkInFrontmatter}`, { ...opts, markdownParser })).toContain('description: "[x](/x)"');
    for (const source of [document, "[first](/first)", linkInFrontmatter]) {
      const plain = rewriteInternalLinks(source, { ...opts, markdownParser });
      const marked = rewriteInternalLinks(`\uFEFF${source}`, { ...opts, markdownParser });
      expect(plain).not.toBe(source);
      expect(marked).toBe(`\uFEFF${plain}`);
      expect(rewriteInternalLinks(marked, { ...opts, markdownParser })).toBe(marked);
    }
  });
});
