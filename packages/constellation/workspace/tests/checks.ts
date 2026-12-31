// Every browser test imports `test` from here. `testPage` gives a new page all the standard checks.
import AxeBuilder from "@axe-core/playwright";
import { type APIResponse, type Page, type Response, expect, test as base } from "@playwright/test";

const WCAG_22_AA = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"];
const THEMES = ["light", "dark"] as const;
const WIDTHS = [320, 768, 1280];

/** Playwright's `test`, failing when a page calls another origin or throws in the browser. */
export const test = base.extend<{ pageStaysHealthy: void }>({
  pageStaysHealthy: [
    async ({ context, baseURL }, use) => {
      const { origin } = new URL(baseURL ?? "");
      const elsewhere = (url: URL) => new URL(url.href.replace(/^ws/, "http")).origin !== origin;
      const calledElsewhere: string[] = [];
      const thrown: string[] = [];
      // Recorded from the requests: Chromium follows a redirect without asking the route handler.
      context.on("request", (request) => {
        if (elsewhere(new URL(request.url()))) calledElsewhere.push(request.url());
      });
      context.on("weberror", (webError) => thrown.push(webError.error().message));
      await context.route(elsewhere, (route) => route.abort());
      await context.routeWebSocket(elsewhere, (socket) => {
        calledElsewhere.push(socket.url());
        return socket.close();
      });
      await use();
      expect(calledElsewhere, "requests to another origin").toEqual([]);
      expect(thrown, "errors thrown in the browser").toEqual([]);
    },
    { auto: true },
  ],
});

/** Fails unless what arrives is a whole page with status 200, and returns its address. */
async function expectWholePage(path: string, arriving: Promise<APIResponse | Response | null>) {
  const cutOff = `${path} did not arrive whole (the server threw or stopped while sending it)`;
  const { response, body } = await arriving
    .then(async (response) => ({ response, body: await response?.text() }))
    .catch((error: unknown) => {
      throw new Error(`${cutOff}: ${String(error)}`);
    });
  expect(response?.status(), `status of ${path}`).toBe(200);
  expect(body?.trimEnd().endsWith("</html>"), cutOff).toBe(true);
  return response?.url();
}

/** Loads a page, fails on a broken render, and waits until its islands respond. */
export async function openPage(page: Page, path: string) {
  // Fetched before the browser opens it: the browser waits out the whole timeout on a page cut off midway.
  const asked = await expectWholePage(path, page.request.get(path, { maxRedirects: 0 }));
  // The checks look at the browser's own answer, which can differ from the first one.
  expect(await expectWholePage(path, page.goto(path)), `address of ${path}`).toBe(asked);
  // shortcut: a `client:visible` island below the fold never hydrates; scroll to it when a page has one.
  await expect(page.locator("astro-island[ssr]")).toHaveCount(0);
}

export async function setTheme(page: Page, theme: (typeof THEMES)[number]) {
  const pageColour = async (mode: (typeof THEMES)[number]) => {
    await page.emulateMedia({ colorScheme: mode });
    // Kumo switches to dark on this attribute, not on the colour scheme.
    await page.evaluate((value) => document.documentElement.setAttribute("data-mode", value), mode);
    return page.evaluate(async () => {
      const ending = document
        .getAnimations()
        .filter((animation) => animation.playState === "running" && animation.effect?.getComputedTiming().endTime !== Infinity);
      await Promise.allSettled(ending.map((animation) => animation.finished));
      return getComputedStyle(document.body).backgroundColor;
    });
  };
  const light = await pageColour("light");
  if (theme === "dark") expect(await pageColour("dark"), "page colour in dark mode").not.toBe(light);
}

export async function expectAccessible(page: Page) {
  const { violations } = await new AxeBuilder({ page }).withTags(WCAG_22_AA).analyze();
  expect(violations.map(({ id, nodes }) => `${id}: ${nodes.map((node) => node.target.join(" ")).join(", ")}`)).toEqual([]);
}

export async function expectNoSidewaysScroll(page: Page) {
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  expect(overflow, "pixels of sideways page scrolling").toBeLessThanOrEqual(0);
}

/** For a page loaded with reduced motion: nothing may still have a transition or animation that takes visible time. */
export async function expectNoMotion(page: Page) {
  const moving = await page.evaluate(() => {
    const takesTime = (durations: string) => durations.split(",").some((duration) => Number.parseFloat(duration) > 0.001);
    // Animations started from a script have no CSS duration to read.
    const running = document
      .getAnimations()
      .filter((animation) => animation.playState === "running" && Number(animation.effect?.getComputedTiming().activeDuration) > 1)
      .map((animation) => `running: ${animation.effect instanceof KeyframeEffect ? animation.effect.target?.outerHTML.slice(0, 100) : ""}`);
    const styled = [...document.querySelectorAll("*")].flatMap((element) =>
      [null, "::before", "::after"]
        .map((pseudo) => getComputedStyle(element, pseudo))
        .filter((style) => takesTime(style.transitionDuration) || (style.animationName !== "none" && takesTime(style.animationDuration)))
        .map(() => element.outerHTML.slice(0, 100)),
    );
    return [...running, ...styled];
  });
  expect(moving, "elements that move despite reduced motion").toEqual([]);
}

/** The standard checks of one page, named by its visible main heading. */
export function testPage(path: string, heading: string) {
  const name = path.replaceAll("/", "") || "home";
  const open = async (page: Page) => {
    await openPage(page, path);
    await expect(page.getByRole("heading", { level: 1, name: heading, exact: true })).toBeVisible();
  };
  test.describe(`${path} page checks`, () => {
    for (const theme of THEMES) {
      for (const width of WIDTHS) {
        test(`${theme}, ${width}px`, async ({ page }, testInfo) => {
          await page.setViewportSize({ width, height: 800 });
          await open(page);
          await setTheme(page, theme);
          const screenshot = testInfo.outputPath(`${name}-${theme}-${width}.png`);
          await page.screenshot({ path: screenshot, fullPage: true });
          await testInfo.attach(`${name}-${theme}-${width}`, { path: screenshot, contentType: "image/png" });
          await expectNoSidewaysScroll(page);
          await expectAccessible(page);
        });
      }
    }

    test("reduced motion", async ({ page }) => {
      await page.emulateMedia({ reducedMotion: "reduce" });
      await open(page);
      await expectNoMotion(page);
    });
  });
}

export { expect };
