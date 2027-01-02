import type { ComponentProps } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { project } from "../../../tests/fixtures.js";
import { StoreContext } from "../state";
import { Delivery } from "./Projects";

type Store = NonNullable<ComponentProps<typeof StoreContext>["value"]>;

it("explains the glossary's address as the API has it, also for an exact release", () => {
  vi.stubGlobal("location", { origin: "https://glossary.example.com" });
  const bookshop = project("bookshop", ["de-DE"]);
  const server = {
    me: { grants: [], admin: false },
    workspace: { projects: { bookshop } },
    sourceDelivery: [],
    releases: [],
    serviceAccounts: [],
    retiredSources: [],
  };
  const shown = renderToStaticMarkup(
    <StoreContext value={{ server } as unknown as Store}>
      <Delivery project={bookshop} />
    </StoreContext>,
  );
  vi.unstubAllGlobals();
  expect(shown).toContain("https://glossary.example.com/api/v1/glossaries/bookshop/default");
  expect(shown).not.toMatch(/\.json|@12/);
  expect(shown).toContain("Add <code>/releases/12</code> at the end for an exact release.");
});
