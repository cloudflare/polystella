import { describe, expect, it } from "vitest";

import { rewriteMdxRelativeImportsForStaging } from "../../src/parsing/rewrite-mdx-imports.js";

const paths = { sourceFilePath: "/site/content/page.mdx", stagedFilePath: "/site/staging/pt-BR/page.mdx" };

describe("rewriteMdxRelativeImportsForStaging", () => {
  it("changes only the specifier in a file with a byte order mark", () => {
    const source = '\uFEFF---\ntitle: t\n---\n\nimport A from "./a.js";\nexport * from "./b.js";\n\n<A />\n';
    expect(rewriteMdxRelativeImportsForStaging(source, paths)).toBe(
      '\uFEFF---\ntitle: t\n---\n\nimport A from "../../content/a.js";\nexport * from "../../content/b.js";\n\n<A />\n',
    );
  });
});
