import { readFile } from "node:fs/promises";

import { expect, openPage, test, testPage } from "./checks";

testPage("/", "Sample page");

test("draws the Kumo components on the server", async ({ page }) => {
  await openPage(page, "/");
  await expect(page.getByRole("complementary")).toContainText("Bookshop");
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Sample page");
  await expect(page.getByText("Made-up data")).toBeVisible();
  await expect(page.getByRole("button", { name: "Publish" })).toBeVisible();
  await expect(page.getByText("1 draft")).toBeVisible();
  await expect(page.getByRole("textbox", { name: "Filter terms" })).toBeVisible();
  await expect(page.getByRole("row")).toHaveCount(4);
  await expect(page.getByText("No style rules yet")).toBeVisible();
});

test("sends no React, or any other script, to the browser", async ({ page }) => {
  const requested: string[] = [];
  page.on("request", (request) => requested.push(request.resourceType()));
  const response = await page.goto("/", { waitUntil: "networkidle" });

  expect(await response?.text()).not.toMatch(/<script|<astro-island|modulepreload/i);
  const handlers = await page.evaluate(() =>
    [...document.querySelectorAll("*")].flatMap((element) => element.getAttributeNames().filter((name) => name.startsWith("on"))),
  );
  expect(handlers, "inline event handlers").toEqual([]);
  expect(requested).toContain("stylesheet");
  expect(requested.filter((type) => type !== "document" && type !== "stylesheet")).toEqual([]);
});

test("runs on workerd without nodejs_compat", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== "workerd");
  // The config the preview server runs; with these flags a Node import makes the page fail.
  const config: unknown = JSON.parse(await readFile(new URL("../dist/workerd/server/wrangler.json", import.meta.url), "utf8"));
  expect(config).toMatchObject({ compatibility_flags: ["no_nodejs_compat", "no_nodejs_compat_v2"] });
  await openPage(page, "/");
});
