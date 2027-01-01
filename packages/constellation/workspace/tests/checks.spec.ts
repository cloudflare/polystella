// The checks themselves: each one must fail on a page that breaks it.
import { expect, expectAccessible, expectNoMotion, expectNoSidewaysScroll, openPage, setTheme, test } from "./checks";

const html = (body: string) => `<!doctype html><html lang="en"><head><title>Broken</title></head><body><main>${body}</main></body></html>`;

/** A test that must fail, and only for `reason`. This `context` is torn down after the guard has run. */
const failsFor = (reason: string) =>
  test.extend({
    context: async ({ context }, use, testInfo) => {
      await use(context);
      expect(testInfo.errors.map((error) => error.message)).toEqual([expect.stringContaining(reason)]);
      testInfo.fail();
    },
  });

failsFor("requests to another origin")("a request to another origin fails the test", async ({ page }) => {
  await page.goto("/");
  await page.evaluate(() => fetch("https://elsewhere.invalid/").catch(() => {}));
});

failsFor("requests to another origin")("a redirect to another origin fails the test", async ({ page, baseURL }) => {
  // Another name for this machine is another origin, and needs no slow lookup.
  const elsewhere = new URL(baseURL ?? "");
  elsewhere.hostname = "localhost";
  await page.route("/leaves", (route) => route.fulfill({ status: 302, headers: { location: elsewhere.href } }));
  await page.goto("/");
  await page.evaluate(() => fetch("/leaves").catch(() => {}));
});

failsFor("requests to another origin")("a WebSocket to another origin fails the test", async ({ page }) => {
  await page.goto("/");
  await page.evaluate(() => new Promise((resolve) => new WebSocket("wss://elsewhere.invalid/").addEventListener("close", resolve)));
});

failsFor("errors thrown in the browser")("an error in the browser fails the test", async ({ page }) => {
  await page.goto("/");
  const thrown = page.waitForEvent("pageerror");
  await page.evaluate(() => void setTimeout(() => void Promise.reject(new Error("thrown in the browser"))));
  await thrown;
});

test("finds a page that is not there", async ({ page }) => {
  await expect(openPage(page, "/missing")).rejects.toThrow("status of /missing");
});

// `page.route` changes only what the browser itself gets, so the first fetch still sees the good page.
const BROKEN_SECOND_ANSWERS = [
  ["is cut off", { contentType: "text/html", body: "<html><p>Half" }, "did not arrive whole"],
  ["is an error", { status: 500, contentType: "text/html", body: "<html></html>" }, "status of /"],
  ["is another page", { status: 302, headers: { location: "/island" } }, "address of /"],
] as const;
for (const [fault, answer, reason] of BROKEN_SECOND_ANSWERS) {
  test(`finds that the browser's own answer ${fault}`, async ({ page }) => {
    await page.route("/", (route) => route.fulfill(answer));
    await expect(openPage(page, "/")).rejects.toThrow(reason);
  });
}

test("finds accessibility errors, WCAG 2.2 ones included", async ({ page }) => {
  await page.setContent(html(`<img src="data:,">`));
  await expect(expectAccessible(page)).rejects.toThrow("image-alt");
  const tiny = `<button style="width:10px;height:10px;padding:0;border:0" aria-label="Small"></button>`;
  await page.setContent(html(tiny + tiny));
  await expect(expectAccessible(page)).rejects.toThrow("target-size");
});

test("finds a missing dark palette, without waiting for endless or paused animations", async ({ page }) => {
  await page.setContent(
    html(
      `<style>@keyframes spin{to{rotate:1turn}}p{animation:spin 1s infinite}div{animation:spin 1s paused}</style><p>Loading</p><div>Paused</div>`,
    ),
  );
  await expect(setTheme(page, "dark")).rejects.toThrow("dark mode");
});

test("finds sideways scrolling", async ({ page }) => {
  await page.setContent(html(`<div style="width:2000px">Wide</div>`));
  await expect(expectNoSidewaysScroll(page)).rejects.toThrow("sideways");
});

test("finds motion, from CSS or from a script", async ({ page }) => {
  await page.setContent(html(`<div style="transition:transform 1s">Moves</div>`));
  await expect(expectNoMotion(page)).rejects.toThrow("reduced motion");
  await page.setContent(html(`<div>Moves</div>`));
  await page.locator("div").evaluate((element) => void element.animate({ opacity: [0, 1] }, { duration: 1000, iterations: Infinity }));
  await expect(expectNoMotion(page)).rejects.toThrow("reduced motion");
});
