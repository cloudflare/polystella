import { expect, expectAccessible, openPage, setTheme, test, testPage } from "./checks";

testPage("/island", "Sample island");

test("hydrates only the menu", async ({ page }) => {
  await openPage(page, "/island");
  await expect(page.locator("astro-island")).toHaveCount(1);
});

for (const theme of ["light", "dark"] as const) {
  test(`the menu works from the keyboard in ${theme}`, async ({ page }) => {
    await openPage(page, "/island");
    await setTheme(page, theme);
    const trigger = page.getByRole("button", { name: "Choose language" });
    const menu = page.getByRole("menu");

    await page.keyboard.press("Tab");
    await expect(trigger).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(page.getByRole("menuitem", { name: "Portuguese" })).toBeFocused();
    await expectAccessible(page);

    await page.keyboard.press("ArrowDown");
    await expect(page.getByRole("menuitem", { name: "French" })).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(menu).toBeHidden();
    await expect(page.getByRole("status")).toHaveText("Chosen language: French");
    await expect(trigger).toBeFocused();

    await page.keyboard.press("Enter");
    await expect(menu).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(menu).toBeHidden();
    await expect(trigger).toBeFocused();
    await expect(page.getByRole("status")).toHaveText("Chosen language: French");
  });
}
