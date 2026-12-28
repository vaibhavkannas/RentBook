import path from "node:path";
import { toActivityEntry } from "@/lib/activity-view";
import { TABS } from "@/lib/app-nav";
import { BRAND } from "@/lib/brand";
import { LATER_ENTRY_LOG_REASON } from "@/lib/domain/month-view";
import { lastDueMonth } from "@/lib/domain/rent-due";
import { firstVacantMonth } from "@/lib/domain/vacancy";
import { addDays, addMonths, currentYm, firstDayOf, todayIso, ymKey } from "@/lib/domain/year-month";
import { CONNECTION_NEEDS_ATTENTION, unavailable } from "@/lib/errors";
import { formatDay, formatMonthTitle, formatRupees } from "@/lib/format";
import { yearCellLabel } from "@/lib/report-copy";
import { headline } from "@/lib/setup-checks";
import {
  DETAILS_SAVED_TOAST,
  logToastText,
  cancelMoveOutToastText,
  moveOutToastText,
  newTenantToastText,
  replaceToastText,
  SETTINGS_SAVED_TOAST,
} from "@/lib/toast-copy";
import { CANCEL_MOVE_OUT_KEPT_NOTE, cancelMoveOutText } from "@/lib/tenancy-view";
import { SAVE_UNCONFIRMED } from "@/lib/request-copy";
import { OFFLINE_REFRESH_MESSAGE } from "@/lib/safe-refresh";
import { undoConfirmationText, undoToastText } from "@/lib/undo-copy";
import { CONFIG_FAULT_MESSAGE, LONG_PORTION, LONG_TENANT, PORTION_NAMES } from "../../tests/support/names";
import { PHONE, isPlainActivityAddress, leaked, scriptsWithoutNonce, sheetAddress, withoutSheetLink, type PwContext, type PwLocator, type PwPage } from "./helpers";

/**
 * The checks of the end-to-end run, and what they are given: the sweep (every page, as the owner and as a member, light and
 * dark) and the journeys. run.ts builds and starts the app, makes a `Run` and calls each check in order, on one server, so a
 * check may expect what an earlier one saved (`needs` names the checks it starts from, so `--only` can still run it).
 *
 * A check throws when something is not as it should be. What the browser noticed while it ran (a console error, a page error,
 * a blocked address, a request that is not to the local server) fails it too: run.ts collects those.
 */

export type Who = "owner" | "member" | "nobody";
export type Scheme = "light" | "dark";

export type Actor = { who: Who; scheme: Scheme; page: PwPage; context: PwContext };

export interface Run {
  /** The address of the local server, such as http://localhost:4123. */
  readonly base: string;
  /** The day the run is on: the Sheet's world is made for it. */
  readonly now: Date;
  /** The secrets and the Sheet's id that no page and no output of the server may hold, by name. */
  readonly canaries: Record<string, string>;
  /** The folder the screenshots of a pass are saved in, or null when none were asked for (--shots). */
  readonly shots: string | null;
  /** The signed-in person (or nobody), in a phone-sized browser window of their own, in the colour scheme; kept for the whole run. */
  actor(who: Who, scheme?: Scheme): Promise<Actor>;
  /** Makes methods of the Sheet fail from now on: `{ getValues: "unavailable" }` (see tests/support/worlds.ts). */
  fail(faults: Record<string, string>): void;
  /** Makes every method of the Sheet work again. */
  heal(): void;
  /** The check expects the server to answer with an HTTP error (a page that is not found, a save the Sheet refuses), which the browser writes to its console. */
  expectsHttpError(): void;
  /** Says something was wrong, and goes on: the check fails at its end with every problem it found. */
  problem(text: string): void;
}

export type Check = { name: string; needs?: readonly string[]; run(run: Run): Promise<void> };

/** A pause, for the few places something has to settle that the page gives no sign of. */
export const sleep = (milliseconds: number) => new Promise<void>((resolve) => setTimeout(resolve, milliseconds));

// The sweep

type Expected = { status: number; path?: string };
type SweepPage = { path: (month: string) => string; owner: Expected; member: Expected; name: string };

/** The pages of the app, with what the owner and a member each get. The owner's own pages (Portion settings, Set up, Diagnostics) say so to a member. */
const PAGES: SweepPage[] = [
  { name: "month", path: () => "/", owner: { status: 200 }, member: { status: 200 } },
  { name: "last-month", path: (month) => `/?month=${month}`, owner: { status: 200 }, member: { status: 200 } },
  { name: "activity", path: () => "/activity", owner: { status: 200 }, member: { status: 200 } },
  { name: "more", path: () => "/more", owner: { status: 200 }, member: { status: 200 } },
  { name: "settings", path: () => "/settings", owner: { status: 200 }, member: { status: 200 } },
  { name: "tenant-p1", path: () => "/tenants/p1", owner: { status: 200 }, member: { status: 200 } },
  { name: "tenant-p5", path: () => "/tenants/p5", owner: { status: 200 }, member: { status: 200 } },
  { name: "setup", path: () => "/setup", owner: { status: 200 }, member: { status: 200 } },
  { name: "diagnostics", path: () => "/diagnostics", owner: { status: 200 }, member: { status: 200 } },
  { name: "overdue", path: () => "/overdue", owner: { status: 200 }, member: { status: 200 } },
  { name: "year", path: () => "/year", owner: { status: 200 }, member: { status: 200 } },
  { name: "alerts", path: () => "/alerts", owner: { status: 200 }, member: { status: 200 } },
  { name: "not-found", path: () => "/no-such-page", owner: { status: 404 }, member: { status: 404 } },
];

/** What the page has, read in the page itself: the top heading and the main area, how wide it draws, which colour scheme it got, and where it is. */
const PROBE = `(() => ({
  h1: document.querySelectorAll("h1").length,
  main: document.querySelectorAll("main").length,
  width: document.documentElement.scrollWidth,
  dark: matchMedia("(prefers-color-scheme: dark)").matches,
  where: location.pathname + location.search,
}))()`;

/** True once the page has one top heading and one main area: a streamed page has two of each while its loading screen is still there. */
const SETTLED = `document.querySelectorAll("h1").length === 1 && document.querySelectorAll("main").length === 1`;

type Probe = { h1: number; main: number; width: number; dark: boolean; where: string };

/** The width of the phone: a page wider than this scrolls sideways. */
// The width the pages are checked at: 390 by default; E2E_WIDTH=360 looks at the narrowest phone.
const PHONE_WIDTH = Number(process.env.E2E_WIDTH ?? 390) || 390;

/** Opens one page as `actor` and returns what is wrong with it, each with who saw it where. */
async function inspect(run: Run, actor: Actor, address: string, expected: Expected, name: string): Promise<string[]> {
  const label = `${actor.who} ${actor.scheme} ${address}`;
  const problems: string[] = [];
  const response = await actor.page.goto(`${run.base}${address}`, { waitUntil: "load" });
  if (response === null) return [`${label}: no answer`];
  // The HTML as the server sent it, read before the page runs on: a page that moves on (a redirect in the browser) loses its body.
  const html = await response.text().catch((error: unknown) => {
    problems.push(`${label}: could not read the page's HTML (${error instanceof Error ? error.message.split("\n")[0] : error})`);
    return "";
  });
  // Anything that goes wrong as the page starts up (hydration, a blocked script) is reported by the browser a moment after load.
  await sleep(200);
  if (response.status() !== expected.status) problems.push(`${label}: status ${response.status()}, expected ${expected.status}`);
  // A page that streams shows its loading screen first and swaps the real page in a moment later: wait for it to settle, and
  // report what is there if it never does.
  for (let waited = 0; waited < 4000 && !(await actor.page.evaluate<boolean>(SETTLED)); waited += 100) await sleep(100);
  const probe = JSON.parse(await actor.page.evaluate<string>(`JSON.stringify(${PROBE})`)) as Probe;
  const expectedPath = expected.path ?? address;
  if (probe.where !== expectedPath) problems.push(`${label}: ended on ${probe.where}, expected ${expectedPath}`);
  if (probe.h1 !== 1) problems.push(`${label}: ${probe.h1} h1 headings, expected 1`);
  if (probe.main !== 1) problems.push(`${label}: ${probe.main} main areas, expected 1`);
  if (probe.width > PHONE_WIDTH) problems.push(`${label}: ${probe.width} px wide, wider than the ${PHONE_WIDTH} px screen`);
  if (probe.dark !== (actor.scheme === "dark")) problems.push(`${label}: the page is not in ${actor.scheme} mode`);
  if (html !== "" && !/<script/i.test(html)) problems.push(`${label}: the page has no script at all, so the nonce check proves nothing`);
  const bare = scriptsWithoutNonce(html);
  if (bare > 0) problems.push(`${label}: ${bare} script tags without a nonce`);
  if (actor.who !== "owner" && html.includes("docs.google.com/spreadsheets")) problems.push(`${label}: the page links to the Sheet, which only the owner is given`);
  const forCanaries = actor.who === "owner" ? withoutSheetLink(html, run.canaries.SHEET_ID ?? "") : html;
  for (const canary of leaked(forCanaries, run.canaries)) problems.push(`${label}: the page holds the ${canary} value`);
  if (run.shots !== null) {
    await actor.page.screenshot({ path: path.join(run.shots, `${actor.who}-${actor.scheme}-${name}.png`), fullPage: true });
  }
  return problems;
}

const sweep: Check = {
  name: "sweep",
  async run(run) {
    const lastMonth = ymKey(addMonths(currentYm(run.now), -1));
    // A page not found makes the browser write "Failed to load resource" to its console.
    run.expectsHttpError();
    const problems: string[] = [];
    for (const scheme of ["light", "dark"] as const) {
      for (const who of ["owner", "member"] as const) {
        const actor = await run.actor(who, scheme);
        for (const page of PAGES) problems.push(...(await inspect(run, actor, page.path(lastMonth), page[who], page.name)));
      }
      const nobody = await run.actor("nobody", scheme);
      problems.push(...(await inspect(run, nobody, "/signin", { status: 200 }, "signin")));
    }
    for (const problem of problems) run.problem(problem);
  },
};

// What the journeys share

const WAIT = 8000;
const [P1, P2, P3, P4, P5] = PORTION_NAMES;
const OWNER = "owner@example.com";

const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const firstLine = (error: unknown) => (error instanceof Error ? error.message : String(error)).split("\n")[0];

/** This month and the one before it, as the screens write them. */
function months(run: Run) {
  const now = currentYm(run.now);
  const before = addMonths(now, -1);
  return { key: ymKey(now), title: formatMonthTitle(now), beforeKey: ymKey(before), beforeTitle: formatMonthTitle(before), today: todayIso(run.now) };
}

/** Waits for something the page shows. */
async function see(locator: PwLocator, what: string, timeout = WAIT): Promise<void> {
  try {
    await locator.first().waitFor({ state: "visible", timeout });
  } catch {
    throw new Error(`Expected to see ${what}, and it did not show`);
  }
}

/** Waits for something to be gone from the page (or never to have been there). */
async function gone(locator: PwLocator, what: string, timeout = WAIT): Promise<void> {
  try {
    await locator.first().waitFor({ state: "hidden", timeout });
  } catch {
    throw new Error(`Expected ${what} to be gone, and it stayed`);
  }
}

async function tap(locator: PwLocator, what: string): Promise<void> {
  try {
    await locator.first().click({ timeout: WAIT });
  } catch (error) {
    throw new Error(`Could not tap ${what} (${firstLine(error)})`);
  }
}

async function type(locator: PwLocator, value: string, what: string): Promise<void> {
  try {
    await locator.first().fill(value, { timeout: WAIT });
  } catch (error) {
    throw new Error(`Could not fill in ${what} (${firstLine(error)})`);
  }
}

/** Polls until `probe` is true. */
async function until(what: string, probe: () => Promise<boolean>, timeout = WAIT): Promise<void> {
  for (let waited = 0; waited < timeout; waited += 100) {
    if (await probe()) return;
    await sleep(100);
  }
  throw new Error(`Waited for ${what}, and it did not happen`);
}

/** Waits until the address is one the test accepts. */
const arrive = (page: PwPage, what: string, accept: (url: URL) => boolean) => until(what, async () => accept(new URL(page.url())));

/**
 * One top heading, one main area, and every control of the page alive (React has taken the page over): only then is a tap sure to
 * do something. The hidden inputs that carry a server action's id are left out: React never gives them properties.
 */
const READY = `(() => {
  const alive = (element) => Object.keys(element).some((key) => key.startsWith("__reactProps$"));
  return document.querySelectorAll("h1").length === 1 && document.querySelectorAll("main").length === 1 &&
    [...document.querySelectorAll("a, button, input:not([type=hidden]), select, textarea")].every(alive);
})()`;

const ready = (page: PwPage) => until("the page to be ready", () => page.evaluate<boolean>(READY));

/** Opens an address, and waits until the page is ready. */
async function open(run: Run, page: PwPage, address: string): Promise<void> {
  await page.goto(`${run.base}${address}`, { waitUntil: "load" });
  await ready(page);
}

const text = (page: PwPage) => page.locator("body").innerText();

/** The month screen's row of a portion: the list item whose heading button holds the portion's name. */
const card = (page: PwPage, name: string) => page.locator("li").filter({ has: page.locator("h2 button").filter({ hasText: name }) });

/** Opens a portion's row (a tap on its line) unless it is open, so that its facts and actions can be reached. */
async function expand(page: PwPage, portion: string): Promise<void> {
  const line = card(page, portion).locator("h2 button");
  if ((await line.first().getAttribute("aria-expanded")) !== "true") await tap(line, `the ${portion} row`);
  await until(`the ${portion} row to open`, async () => (await line.first().getAttribute("aria-expanded")) === "true");
  // The row opens with a movement: a tap in the middle of it can go down on a button and come up beside it, which is no tap.
  const height = async () => (await card(page, portion).first().boundingBox())?.height;
  let before = await height();
  await until(`the ${portion} row to stop moving`, async () => {
    await sleep(50);
    const now = await height();
    const still = now === before;
    before = now;
    return still;
  });
}

/** The month screen's title, whichever month it shows. */
const title = (page: PwPage, month: string) => page.getByRole("heading", { level: 1 }).filter({ hasText: month });

/** The toast on the screen: it lives in a status region, and goes after four seconds. */
const toast = (page: PwPage, words: string) => see(page.getByRole("status").filter({ hasText: words }), `the toast "${words}"`);

const dialog = (page: PwPage) => page.getByRole("dialog");

const onMonth = (key: string | null) => (url: URL) => url.pathname === "/" && url.searchParams.get("month") === key;

/** Opens the Log payment sheet of a portion's card. */
async function openLog(page: PwPage, portion: string): Promise<PwLocator> {
  await expand(page, portion);
  await tap(card(page, portion).getByRole("button", { name: "Log payment", exact: true }), `Log payment on ${portion}`);
  await see(dialog(page).getByRole("heading", { name: "Log payment" }), "the Log payment sheet");
  return dialog(page);
}

/**
 * The pill of a card ("Paid", "Pending", "Overdue", "Vacant"). "Unpaid" is a card with no payment, which says Pending until its
 * rent counts as overdue (from the 6th) and Overdue after: the checks do not depend on the day they run.
 */
const pill = (page: PwPage, portion: string, word: string) =>
  card(page, portion).getByText(word === "Unpaid" ? /^(Pending|Overdue)$/ : word, word === "Unpaid" ? {} : { exact: true });

// 1. A Sheet that cannot be read

const READS = { getManyValues: "unavailable", getValues: "unavailable", listTabs: "unavailable" };
const CONFIG_READS = { getManyValues: "config", getValues: "config", listTabs: "config" };

const loadError: Check = {
  name: "load-error",
  async run(run) {
    const owner = (await run.actor("owner")).page;
    const member = (await run.actor("member")).page;
    // Google not answering: the same words on every screen that reads the Sheet, and a way to try again.
    run.fail(READS);
    for (const address of ["/", "/activity", "/tenants/p1"]) {
      await open(run, owner, address);
      await see(owner.getByText(unavailable().message), `"${unavailable().message}" on ${address}`);
      await see(owner.getByRole("link", { name: "Try again" }), `Try again on ${address}`);
    }
    // A wrong setting: the owner is sent to Set up, anyone else is told to ask the owner.
    run.fail(CONFIG_READS);
    await open(run, owner, "/");
    await see(owner.getByText(CONFIG_FAULT_MESSAGE), "the connection problem, for the owner");
    await see(owner.getByRole("link", { name: /Open Set up/ }), "the way to Set up, for the owner");
    await open(run, member, "/");
    await see(member.getByText(CONNECTION_NEEDS_ATTENTION), "the member's words for a connection problem");
    if (await member.getByText(CONFIG_FAULT_MESSAGE).count()) throw new Error("A member can read the connection problem's detail");
    if (await member.getByRole("link", { name: /Open Set up/ }).count()) throw new Error("A member is offered Set up");
    // Mended: Try again brings the cards back.
    run.heal();
    await tap(owner.getByRole("link", { name: "Try again" }), "Try again (owner)");
    await see(card(owner, P1), "the first card, after Try again");
    await tap(member.getByRole("link", { name: "Try again" }), "Try again (member)");
    await see(card(member, P1), "the first card for a member, after Try again");
  },
};

// 2. Signed out

const signin: Check = {
  name: "signin",
  async run(run) {
    const { page } = await run.actor("nobody");
    await page.goto(`${run.base}/`, { waitUntil: "load" });
    await arrive(page, "the sign-in page", (url) => url.pathname === "/signin");
    await see(page.getByRole("heading", { level: 1 }).filter({ hasText: BRAND.name }), `the name ${BRAND.name} as the heading`);
    await see(page.getByRole("button", { name: "Sign in with Google" }), "the Sign in with Google button");
    if (await page.getByRole("navigation", { name: "Main" }).count()) throw new Error("The sign-in page shows the tab bar");
  },
};

// 3. The tab bar

const tabBar: Check = {
  name: "tab-bar",
  async run(run) {
    const { page } = await run.actor("owner");
    for (const [address, current] of [["/", "Month"], ["/activity", "Activity"], ["/more", "More"], ["/tenants/p1", "Month"]]) {
      await open(run, page, address);
      const links = page.getByRole("navigation", { name: "Main" }).getByRole("link");
      const count = await links.count();
      if (count !== TABS.length) throw new Error(`${address}: ${count} tabs, expected ${TABS.length}`);
      for (let at = 0; at < count; at += 1) {
        const tab = links.nth(at);
        const name = (await tab.innerText()).trim();
        const box = await tab.boundingBox();
        if (box === null || box.height < 44) throw new Error(`${address}: the ${name} tab is ${box?.height ?? 0} px high, under 44`);
        const mark = await tab.getAttribute("aria-current");
        if ((mark === "page") !== (name === current)) throw new Error(`${address}: the ${name} tab is ${mark === "page" ? "" : "not "}marked as the current one`);
      }
    }
  },
};

// 4. Back keeps the month

const backKeepsMonth: Check = {
  name: "back-keeps-month",
  async run(run) {
    const { beforeKey, beforeTitle } = months(run);
    const { page } = await run.actor("owner");
    const details = page.getByRole("link", { name: new RegExp(` for ${escape(P1)}$`) });
    const tabLink = (name: string) => page.getByRole("navigation", { name: "Main" }).getByRole("link", { name, exact: true });
    const backOnMonth = async (what: string) => {
      await arrive(page, `${what}: the month screen of ${beforeTitle}`, onMonth(beforeKey));
      await see(title(page, beforeTitle), `${what}: the heading ${beforeTitle}`);
    };

    await open(run, page, "/");
    await tap(page.getByRole("button", { name: "Previous month" }), "the previous-month arrow");
    await backOnMonth("the arrow");
    // The arrow back on a tenant page.
    await expand(page, P1);
    await tap(details, "the tenant page link");
    await arrive(page, "the tenant page, in that month", (url) => url.pathname === "/tenants/p1" && url.searchParams.get("month") === beforeKey);
    await tap(page.getByRole("link", { name: "Back to month" }), "the arrow back");
    await backOnMonth("the arrow back");
    // The system's Back.
    await expand(page, P1);
    await tap(details, "the tenant page link, again");
    await arrive(page, "the tenant page, again", (url) => url.pathname === "/tenants/p1");
    await page.goBack();
    await backOnMonth("Back");
    // Another tab and the Month tab.
    await tap(tabLink("Activity"), "the Activity tab");
    await arrive(page, "Activity, in that month", (url) => url.pathname === "/activity" && url.searchParams.get("month") === beforeKey);
    await tap(tabLink("Month"), "the Month tab");
    await backOnMonth("the Month tab");
  },
};

// 4b. Months switch on the spot

/** Counts the requests the router makes to the server for a page (not the quiet prefetches): the page asks for them with the RSC header. */
const WATCH_PAGE_REQUESTS = `(() => {
  if (window.__pageRequests) return;
  window.__pageRequests = [];
  const original = window.fetch;
  window.fetch = function (input, init) {
    try {
      const headers = new Headers((init && init.headers) || (input && input.headers) || {});
      if (headers.get("rsc") && !headers.get("next-router-prefetch")) window.__pageRequests.push(String((input && input.url) || input));
    } catch {}
    return original.apply(this, arguments);
  };
})()`;
const pageRequests = (page: PwPage) => page.evaluate<number>("window.__pageRequests.length");

/** A finger drawn across the summary card from x to x2, as the touch events a phone sends. */
const swipe = (from: number, to: number) => `(() => {
  const target = document.querySelector('[aria-label="Month summary"]');
  const touch = (x) => new Touch({ identifier: 1, target, clientX: x, clientY: 300 });
  const send = (type, x, held) => target.dispatchEvent(new TouchEvent(type, { bubbles: true, cancelable: true, touches: held ? [touch(x)] : [], targetTouches: held ? [touch(x)] : [], changedTouches: [touch(x)] }));
  send("touchstart", ${from}, true);
  send("touchend", ${to}, false);
})()`;

const monthSwitch: Check = {
  name: "month-switch",
  async run(run) {
    const { key, title: nowTitle, beforeKey, beforeTitle } = months(run);
    const twoBefore = addMonths(currentYm(run.now), -2);
    const { page } = await run.actor("owner");
    await open(run, page, "/");
    await page.evaluate(WATCH_PAGE_REQUESTS);
    // The arrows switch month with no request to the server, and keep the month in the address.
    await tap(page.getByRole("button", { name: "Previous month" }), "the previous-month arrow");
    await arrive(page, "the address of last month", onMonth(beforeKey));
    await see(title(page, beforeTitle), `the heading ${beforeTitle}`);
    await tap(page.getByRole("button", { name: "Previous month" }), "the previous-month arrow, again");
    await arrive(page, "the address of two months ago", onMonth(ymKey(twoBefore)));
    await see(title(page, formatMonthTitle(twoBefore)), `the heading ${formatMonthTitle(twoBefore)}`);
    // Another month has no Needs attention rows and a way back to this one, instead of the refresh button.
    if (await page.getByRole("region", { name: "Needs attention" }).count()) throw new Error("Needs attention shows on another month");
    await see(page.getByRole("button", { name: "This month" }), "the This month button");
    if (await page.getByRole("button", { name: "Refresh", exact: true }).count()) throw new Error("The refresh button shows on another month");
    await tap(page.getByRole("button", { name: "This month" }), "This month");
    await arrive(page, "the plain address of this month", onMonth(null));
    await see(title(page, nowTitle), `the heading ${nowTitle}`);
    await see(page.getByRole("button", { name: "Refresh", exact: true }), "the refresh button, back on this month");
    // A swipe to the left is the next month, and to the right the one before.
    await page.evaluate(swipe(300, 120));
    await arrive(page, "the next month, after a swipe", (url) => url.pathname === "/" && url.searchParams.get("month") === ymKey(addMonths(currentYm(run.now), 1)));
    await page.evaluate(swipe(120, 300));
    await arrive(page, "this month again, after a swipe back", onMonth(null));
    // The summary and the rows are the month's own.
    const switched = await pageRequests(page);
    if (switched !== 0) throw new Error(`Switching month asked the server for the page ${switched} times, expected none`);
    // The month picker still opens, and a month far outside the window is a navigation to the server.
    await tap(page.getByRole("button", { name: new RegExp(`^${escape(nowTitle)}`) }), "the month title");
    await see(dialog(page).getByRole("heading", { name: "Choose month" }), "the month picker");
    await tap(dialog(page).getByRole("button", { name: "Previous year" }), "Previous year");
    await tap(dialog(page).getByRole("button", { name: "Previous year" }), "Previous year, again");
    await tap(dialog(page).getByRole("button", { name: "Jan", exact: true }), "January");
    const far = `${Number(key.slice(0, 4)) - 2}-01`;
    await arrive(page, "the address of a month outside the window", onMonth(far));
    await see(title(page, formatMonthTitle({ year: Number(far.slice(0, 4)), month: 1 })), "the heading of the far month");
    if ((await pageRequests(page)) < 1) throw new Error("A month outside the window was shown without asking the server for it");
    // A typed address in a year the app does not support shows this month, and the arrow stops at the last month it does.
    await open(run, page, "/?month=0999-05");
    await see(title(page, nowTitle), `the heading ${nowTitle}, for a month of the year 999`);
    await open(run, page, "/?month=2100-12");
    await see(title(page, "December 2100"), "the heading of the last month");
    if (!(await page.evaluate<boolean>(`document.querySelector('button[aria-label="Next month"]').disabled`))) throw new Error("The next-month arrow is on at the last month");
  },
};

// 4c. Rows, chips and the refresh button

const rowsAndChips: Check = {
  name: "rows-and-chips",
  async run(run) {
    const { page } = await run.actor("owner");
    await open(run, page, "/");
    const chips = page.getByRole("group", { name: "Filter portions" });
    const rows = page.locator("h2 button");
    const rowCount = async () => rows.count();
    if ((await rowCount()) !== 5) throw new Error(`The month screen has ${await rowCount()} rows, expected 5`);
    // A chip narrows the rows to its kind and says how many there are.
    for (const [chip, expected] of [["Unpaid", 2], ["Paid", 1], ["Vacant", 2], ["All", 5]] as const) {
      await tap(chips.getByRole("button", { name: new RegExp(`^${chip}`) }), `the ${chip} chip`);
      await until(`${expected} rows under ${chip}`, async () => (await rowCount()) === expected);
      if ((await chips.getByRole("button", { name: new RegExp(`^${chip}`) }).getAttribute("aria-pressed")) !== "true") throw new Error(`The ${chip} chip is not pressed`);
      const label = await chips.getByRole("button", { name: new RegExp(`^${chip}`) }).innerText();
      if (!label.includes(String(expected))) throw new Error(`The ${chip} chip says "${label.replace(/\n/g, " ")}", expected the count ${expected}`);
    }
    // A row opens on a tap, and only one is open at a time.
    const first = rows.nth(0);
    const second = rows.nth(1);
    const open1 = async (row: PwLocator) => (await row.getAttribute("aria-expanded")) === "true";
    if (await open1(first)) throw new Error("A row is open before it was tapped");
    await tap(first, "the first row");
    await until("the first row to open", () => open1(first));
    await see(page.getByRole("button", { name: "Edit amount", exact: true }), "Edit amount in the open row");
    await tap(second, "the second row");
    await until("the second row to open", () => open1(second));
    // The open row, for a look (only when screenshots were asked for): the accordion has finished moving after a moment.
    if (run.shots !== null) {
      await sleep(400);
      await page.screenshot({ path: path.join(run.shots, "owner-light-open-row.png") });
    }
    if (await open1(first)) throw new Error("Two rows are open at once");
    // The closed row's actions cannot be reached or read.
    await until("the closed row's actions to be out of reach", async () => (await page.getByRole("button", { name: "Edit amount", exact: true }).count()) === 0);
    await tap(second, "the second row, to close it");
    await until("the second row to close", async () => !(await open1(second)));
  },
};

/** The Year screen's month cells narrower or lower than a thumb needs (44 px), as text; nothing when every one is big enough. */
const SMALL_YEAR_CELLS = `(() => {
  const small = [...document.querySelectorAll('ol[aria-label^="Months of"] > li')]
    .map((cell) => cell.getBoundingClientRect())
    .filter((box) => box.width < 44 || box.height < 44);
  return small.length === 0 ? "" : small.length + " cells are smaller than 44 px, the first " + Math.round(small[0].width) + " by " + Math.round(small[0].height);
})()`;

/** What of the month screen's header and summary card does not fit its box, as text; nothing when all of it fits. */
const MISFITS = `(() => {
  const found = [];
  const box = (element) => element.getBoundingClientRect();
  const row = document.querySelector('nav[aria-label="Month"]').parentElement;
  const buttons = [...row.querySelectorAll("button")].map(box);
  if (Math.max(...buttons.map((b) => b.top)) >= Math.min(...buttons.map((b) => b.bottom))) found.push("the header is on two lines");
  for (let i = 1; i < buttons.length; i++) if (buttons[i].left < buttons[i - 1].right) found.push("two header buttons overlap");
  const card = document.querySelector('section[aria-label="Month summary"]');
  for (const part of [row, card, ...card.querySelectorAll("*")]) {
    if (part.closest("svg")) continue;
    const range = document.createRange();
    range.selectNodeContents(part);
    const holder = part.closest("a") || card;
    if (part !== row && range.getBoundingClientRect().right > box(holder).right + 0.5) found.push(part.tagName + " " + part.textContent + " runs out of its box");
  }
  if (document.documentElement.scrollWidth > innerWidth) found.push("the page scrolls sideways");
  return found.join("; ");
})()`;

const narrowPhone: Check = {
  name: "narrow-phone",
  async run(run) {
    // The browser writes each request that finds no connection to its console.
    run.expectsHttpError();
    const { page, context } = await run.actor("owner");
    const september = `/?month=${currentYm(run.now).year - 1}-09`;
    for (const width of [320, 360, 390]) {
      await page.setViewportSize({ width, height: 844 });
      // This month (the refresh button), the one before it (the way back to this month) and the longest month name.
      for (const address of ["/", `/?month=${months(run).beforeKey}`, september]) {
        await open(run, page, address);
        const misfits = await page.evaluate<string>(MISFITS);
        if (misfits !== "") throw new Error(`${address} at ${width} px: ${misfits}`);
        if (run.shots !== null) await page.screenshot({ path: path.join(run.shots, `narrow-${width}-${address.replace(/\W+/g, "")}.png`) });
      }
      // The Year screen's cells stay big enough to tap.
      await open(run, page, "/year");
      const small = await page.evaluate<string>(SMALL_YEAR_CELLS);
      if (small !== "") throw new Error(`/year at ${width} px: ${small}`);
      if (run.shots !== null) await page.screenshot({ path: path.join(run.shots, `narrow-${width}-year.png`) });
      // Offline the age of the figures is a longer line.
      await open(run, page, "/");
      await context.setOffline(true);
      try {
        await see(page.getByRole("region", { name: "Month summary" }).getByText(/Offline, updated/), "Offline in the summary");
        const misfits = await page.evaluate<string>(MISFITS);
        if (misfits !== "") throw new Error(`Offline at ${width} px: ${misfits}`);
        if (run.shots !== null) await page.screenshot({ path: path.join(run.shots, `narrow-${width}-offline.png`) });
      } finally {
        await context.setOffline(false);
      }
    }
    await page.setViewportSize({ width: PHONE_WIDTH, height: 844 });
  },
};

const refreshButton: Check = {
  name: "refresh-button",
  async run(run) {
    const { page } = await run.actor("owner");
    await open(run, page, "/");
    const button = page.getByRole("button", { name: "Refresh", exact: true });
    const summary = page.getByRole("region", { name: "Month summary" });
    const box = async (locator: PwLocator) => JSON.stringify(await locator.boundingBox());
    const before = { button: await box(button), summary: await box(summary) };
    await tap(button, "the refresh button");
    await until("the refresh to be shown as under way", async () => (await button.getAttribute("aria-busy")) === "true");
    // Nothing moves while it turns.
    if ((await box(button)) !== before.button || (await box(summary)) !== before.summary) throw new Error("The layout moved while the refresh button turned");
    await see(summary.getByText(/Updating…/), "Updating… in the summary");
    // Then the figures are shown again with the words of how fresh they are, and the button settles back.
    await until("the refresh to finish", async () => (await button.getAttribute("aria-busy")) === "false", 6000);
    await see(summary.getByText(/Updated just now/), "Updated just now in the summary");
    // The check shows for a moment (the button goes green) and goes; the button keeps its place all the way.
    await until("the check to go", async () => !((await button.getAttribute("class")) ?? "").includes("bg-success-bg") && (await box(button)) === before.button, 4000);
    if ((await box(summary)) !== before.summary) throw new Error("The summary moved after the refresh");
  },
};


// 5. The reports

/** Opens the collapsed Needs attention row (it is closed on every visit) so that its rows can be reached. */
async function openAttention(page: PwPage): Promise<void> {
  const row = page.getByRole("button", { name: /^Needs attention/ });
  if ((await row.getAttribute("aria-expanded")) !== "true") await tap(row, "the Needs attention row");
  await until("the Needs attention row to open", async () => (await row.getAttribute("aria-expanded")) === "true");
}

const reports: Check = {
  name: "reports",
  async run(run) {
    const { key, beforeKey, beforeTitle } = months(run);
    const { page } = await run.actor("owner");
    await open(run, page, "/");
    // Needs attention is one collapsed row with the most pressing headline; its rows are out of reach until it is opened.
    const attention = page.getByRole("button", { name: /^Needs attention/ });
    if ((await attention.getAttribute("aria-expanded")) !== "false") throw new Error("Needs attention is not collapsed on a visit");
    if (!(await attention.innerText()).includes("Rent overdue")) throw new Error("The collapsed row does not name the most pressing item");
    if (await page.getByRole("link", { name: /^Rent overdue/ }).count()) throw new Error("A Needs attention row can be reached while it is collapsed");
    // Needs attention, then Overdue rent, then a month in it.
    await openAttention(page);
    if (run.shots !== null) await page.screenshot({ path: path.join(run.shots, "attention-open.png"), fullPage: true });
    await tap(page.getByRole("link", { name: /^Rent overdue/ }), "the Rent overdue row of Needs attention");
    await arrive(page, "Overdue rent", (url) => url.pathname === "/overdue");
    await see(page.getByRole("heading", { level: 1, name: "Overdue rent" }), "the Overdue rent heading");
    const owes = page.locator("li").filter({ has: page.getByRole("heading", { name: P3, exact: true }) });
    await tap(owes.getByRole("link", { name: new RegExp(`^${escape(beforeTitle)}`) }), `${P3}'s ${beforeTitle} row`);
    await arrive(page, `${beforeTitle}'s month screen`, onMonth(beforeKey));
    await see(title(page, beforeTitle), `the heading ${beforeTitle}`);
    // Year at a glance, then a month in it.
    await tap(page.getByRole("link", { name: "Year at a glance" }), "Year at a glance");
    await arrive(page, "the Year screen", (url) => url.pathname === "/year");
    const cell = yearCellLabel({ month: addMonths(currentYm(run.now), -1), state: "paid", received: 5450, due: 5450 }, P1);
    await tap(page.getByRole("link", { name: cell }), `the year cell "${cell}"`);
    await arrive(page, `${beforeTitle} from the year`, onMonth(beforeKey));
    // Agreements and hikes, from the card on this month's screen.
    await open(run, page, "/");
    await openAttention(page);
    await tap(page.getByRole("link", { name: /agreement ended$/ }), "the agreement row of Needs attention");
    await arrive(page, "Agreements and hikes", (url) => url.pathname === "/alerts");
    const ended = page.locator("li").filter({ has: page.getByRole("heading", { name: P3, exact: true }) });
    await see(ended.getByText("Ended", { exact: true }), `Ended on ${P3}`);
    const hike = page.locator("li").filter({ has: page.getByRole("heading", { name: P2, exact: true }) });
    await see(hike.getByText("Next payment", { exact: true }), `Next payment on ${P2}`);
    // More, Set up, and back.
    await tap(page.getByRole("navigation", { name: "Main" }).getByRole("link", { name: "More", exact: true }), "the More tab");
    // The owner's way to the Sheet itself: a plain link that opens in a new tab (never framed). The run's Sheet id is made up, so
    // only the shape of the address is checked, and the link is not tapped.
    const sheetLink = page.getByRole("link", { name: /^Open Google Sheet/ });
    await see(sheetLink, "the Open Google Sheet link on More");
    const moreHref = (await sheetLink.getAttribute("href")) ?? "";
    if (moreHref !== sheetAddress(run.canaries.SHEET_ID ?? "") || !/^https:\/\/docs\.google\.com\/spreadsheets\/d\/[A-Za-z0-9_-]+\/edit$/.test(moreHref)) {
      run.problem("the Open Google Sheet link on More does not go to the Sheet's address");
    }
    if ((await sheetLink.getAttribute("target")) !== "_blank" || (await sheetLink.getAttribute("rel")) !== "noopener noreferrer") {
      run.problem("the Open Google Sheet link on More does not open in a new tab with noopener noreferrer");
    }
    await tap(page.getByRole("link", { name: /^Set up/ }), "Set up");
    await arrive(page, "Set up", (url) => url.pathname === "/setup" && url.searchParams.get("month") === key);
    await see(page.getByRole("link", { name: "Open Google Sheet", exact: true }), "the Open Google Sheet link on Set up");
    const allGood = headline([{ id: "x", step: 1, title: "x", status: "ok", detail: "" }]);
    await see(page.getByText(allGood, { exact: true }), `"${allGood}" on Set up`);
    await tap(page.getByRole("link", { name: "Back to More" }), "the arrow back");
    await arrive(page, "More", (url) => url.pathname === "/more");
  },
};


// 5b. Overdue on the month screen, and the Appearance control

const overdueState: Check = {
  name: "overdue-state",
  async run(run) {
    const { key } = months(run);
    const { page } = await run.actor("owner");
    await open(run, page, "/");
    // Rent counts as overdue from the 6th, so what a card with no payment says depends on the day: Overdue when its month is
    // on or before the last due month, Pending after. Bala's card in this month has no payment in the world of the run.
    const overdue = ymKey(lastDueMonth(todayIso(run.now))) >= key;
    await see(pill(page, P2, overdue ? "Overdue" : "Pending"), `${P2} marked ${overdue ? "Overdue" : "Pending"} on ${todayIso(run.now)}`);
    // The month before is always overdue for a card with no payment: Chitra paid nothing for it.
    await open(run, page, `/?month=${months(run).beforeKey}`);
    await see(pill(page, P3, "Overdue"), `${P3} Overdue last month`);
    // The Unpaid chip still lists the overdue card.
    await tap(page.getByRole("button", { name: /^Unpaid/ }), "the Unpaid chip");
    await see(card(page, P3), `${P3} under the Unpaid chip`);
  },
};

const appearance: Check = {
  name: "appearance",
  async run(run) {
    const { page } = await run.actor("owner", "light");
    const theme = () => page.evaluate<string>(`document.documentElement.getAttribute("data-theme") || "none"`);
    const background = () => page.evaluate<string>(`getComputedStyle(document.body).backgroundColor`);
    await open(run, page, "/more");
    if ((await theme()) !== "none") throw new Error("A first visit has a theme chosen");
    const light = await background();
    await tap(page.getByRole("button", { name: "Dark", exact: true }), "Dark");
    await until("the page to turn dark", async () => (await theme()) === "dark");
    const dark = await background();
    if (dark === light) throw new Error("Dark changed no colour");
    if ((await page.getByRole("button", { name: "Dark", exact: true }).first().getAttribute("aria-pressed")) !== "true") throw new Error("Dark is not marked as chosen");
    // It is remembered: the next page the server draws is dark from the first paint, and More shows Dark pressed.
    await open(run, page, "/activity");
    if ((await theme()) !== "dark") throw new Error("The choice was not remembered on the next page");
    await open(run, page, "/more");
    if ((await page.getByRole("button", { name: "Dark", exact: true }).first().getAttribute("aria-pressed")) !== "true") throw new Error("More does not show Dark after a reload");
    await tap(page.getByRole("button", { name: "Light", exact: true }), "Light");
    await until("the page to turn light", async () => (await theme()) === "light" && (await background()) === light);
    await tap(page.getByRole("button", { name: "Auto", exact: true }), "Auto");
    await until("Auto to take the attribute off", async () => (await theme()) === "none");
    await open(run, page, "/more");
    if ((await theme()) !== "none") throw new Error("Auto left a choice behind");
    // The browser bar: after Light, a reload and Auto, the page has the same colour for each scheme of the phone as one drawn in Auto.
    const barColours = () =>
      page.evaluate<string>(`JSON.stringify([...document.querySelectorAll('meta[name="theme-color"]')].map((meta) => [meta.media, meta.content]))`);
    const auto = await barColours();
    await tap(page.getByRole("button", { name: "Light", exact: true }), "Light");
    await until("the page to turn light again", async () => (await theme()) === "light");
    await open(run, page, "/more");
    if ((await barColours()) === auto) throw new Error("Light left the browser bar's colours as they were");
    await tap(page.getByRole("button", { name: "Auto", exact: true }), "Auto");
    await until("Auto to take the attribute off again", async () => (await theme()) === "none");
    if ((await barColours()) !== auto) throw new Error(`The browser bar's colours after Light, a reload and Auto are ${await barColours()}, expected ${auto}`);
  },
};

// 6. A save that fails

const saveError: Check = {
  name: "save-error",
  async run(run) {
    run.expectsHttpError();
    const { page } = await run.actor("owner");
    await open(run, page, "/");
    const sheet = await openLog(page, P3);
    run.fail({ updateValues: "unavailable", cloneRow: "unavailable" });
    await tap(sheet.getByRole("button", { name: "Save to Sheet" }), "Save to Sheet");
    // The card turns Paid at once and the sheet steps aside; when Google fails the card is put back and the toast says so, with Try again.
    await toast(page, unavailable().message);
    await see(pill(page, P3, "Unpaid"), `${P3} back to Pending after the failed save`);
    await gone(dialog(page), "the sheet, while the toast offers Try again");
    // Try again brings the sheet back with what was typed and the same words, and the form is free again; nothing was saved.
    await tap(page.getByRole("status").getByRole("button", { name: "Try again" }), "Try again");
    await see(dialog(page).getByText(unavailable().message), `"${unavailable().message}" in the sheet`);
    if (await sheet.getByRole("button", { name: "Save to Sheet" }).isDisabled()) throw new Error("The form stays locked after a failed save");
    run.heal();
    await tap(sheet.getByRole("button", { name: "Close", exact: true }), "Close");
    await gone(dialog(page), "the sheet");
    await see(pill(page, P3, "Unpaid"), `${P3} still Pending`);
  },
};

// 6b. A save that is answered after its sheet is gone

/** Holds the answer of POST /api/payments until `release()`: a slow Google, made to order. */
const hold = { on: false, gate: Promise.resolve(), release: () => {} };
let holdInstalled = false;

const twoSheets: Check = {
  name: "two-sheets",
  needs: ["save-error"],
  async run(run) {
    const { title: monthTitle } = months(run);
    const actor = await run.actor("owner");
    const page = actor.page;
    if (!holdInstalled) {
      holdInstalled = true;
      await actor.context.route(/\/api\/payments$/, async (route) => {
        if (hold.on) await hold.gate;
        await route.continue();
      });
    }
    const startHold = () => {
      hold.on = true;
      hold.gate = new Promise<void>((resolve) => (hold.release = resolve));
    };
    const endHold = () => {
      hold.on = false;
      hold.release();
    };
    await open(run, page, "/");
    try {
      // First save: held. The card turns Paid at once. Then a second sheet is opened, and something is typed in it.
      startHold();
      const first = await openLog(page, P3);
      await tap(first.getByRole("button", { name: "Save to Sheet" }), "Save to Sheet (first)");
      await see(pill(page, P3, "Paid"), `${P3} Paid at once`);
      const second = await openLog(page, P2);
      await type(second.getByLabel("Amount received (₹)"), "13000", "the amount of the second sheet");
      // The first answer comes while the second sheet is open: it must not close it or empty it.
      endHold();
      await toast(page, logToastText(P3, 9000, monthTitle));
      await see(dialog(page).getByRole("heading", { name: "Log payment" }), "the second sheet, still open");
      if ((await second.getByLabel("Amount received (₹)").inputValue()) !== "13000") throw new Error("The second sheet lost what was typed in it");
      await tap(second.getByRole("button", { name: "Close", exact: true }), "Close the second sheet");
      await gone(dialog(page), "the second sheet");

      // Second scenario: the log entry will not save. The answer arrives after the sheet is gone: the owner is still told, and can retry.
      await expand(page, P3);
      await tap(card(page, P3).getByRole("button", { name: "Undo", exact: true }), `Undo on ${P3}`);
      await tap(dialog(page).getByRole("button", { name: "Undo payment", exact: true }), "Undo payment");
      await see(card(page, P3).getByText(/^(Pending|Overdue)$/), `${P3} unpaid again`);
      await sleep(300);
      run.fail({ appendRow: "unavailable" });
      startHold();
      const third = await openLog(page, P3);
      await tap(third.getByRole("button", { name: "Save to Sheet" }), "Save to Sheet (third)");
      await see(pill(page, P3, "Paid"), `${P3} Paid at once, again`);
      await openLog(page, P2);
      endHold();
      const notice = page.getByRole("alert").filter({ hasText: "Payments Log entry didn't save" });
      await see(notice, "the Payments Log notice, outside the sheets");
      await see(dialog(page).getByRole("heading", { name: "Log payment" }), "the second sheet, still open");
      run.heal();
      await tap(dialog(page).getByRole("button", { name: "Close", exact: true }), "Close the second sheet");
      await tap(notice.getByRole("button", { name: "Retry log entry" }), "Retry log entry");
      await gone(notice, "the notice, after the retry");
      await toast(page, "Payments Log entry saved");
    } finally {
      endHold();
      run.heal();
    }
  },
};

// 6c. A skipped month, logged after a later one

const lateMonth: Check = {
  name: "late-month",
  needs: ["two-sheets"],
  async run(run) {
    run.expectsHttpError();
    const { beforeKey, title: monthTitle } = months(run);
    const owner = (await run.actor("owner")).page;
    const member = (await run.actor("member")).page;
    const logButton = (page: PwPage) => card(page, P3).getByRole("button", { name: "Log payment", exact: true });
    // P3 has no payment for the month before this one. The payment of this month is taken back, so that month can be logged.
    await open(run, owner, "/");
    await expand(owner, P3);
    await tap(card(owner, P3).getByRole("button", { name: "Undo", exact: true }), `Undo on ${P3}`);
    await tap(dialog(owner).getByRole("button", { name: "Undo payment", exact: true }), "Undo payment");
    await toast(owner, undoToastText(P3));
    await open(run, member, `/?month=${beforeKey}`);
    const sheet = await openLog(member, P3);
    // Meanwhile the owner logs this month, so the member's screen is out of date: the Sheet refuses, and the card goes back.
    await open(run, owner, "/");
    await tap((await openLog(owner, P3)).getByRole("button", { name: "Save to Sheet" }), "Save to Sheet (owner)");
    await toast(owner, logToastText(P3, 9000, monthTitle));
    await tap(sheet.getByRole("button", { name: "Save to Sheet" }), "Save to Sheet (member)");
    await see(sheet.getByText(LATER_ENTRY_LOG_REASON), "why the skipped month is refused, in the sheet");
    await tap(sheet.getByRole("button", { name: "Close", exact: true }), "Close");
    await gone(dialog(member), "the sheet");
    await see(pill(member, P3, "Unpaid"), `${P3} back to unpaid`);
    // The card says so itself from now on, and offers no Log payment.
    await see(card(member, P3).getByText(LATER_ENTRY_LOG_REASON), "the reason on the card");
    if (await logButton(member).count()) throw new Error("Log payment is offered for a month that cannot be logged");
  },
};

// 6d. Undo on the toast, the second tap of a double tap, and no connection

/** Undoes the payment of a portion from the undo sheet that is open. */
async function confirmUndo(page: PwPage, portion: string): Promise<void> {
  await see(dialog(page).getByRole("heading", { name: "Undo payment?" }), "the undo question");
  await tap(dialog(page).getByRole("button", { name: "Undo payment", exact: true }), "Undo payment");
  await toast(page, undoToastText(portion));
  await see(pill(page, portion, "Unpaid"), `${portion} unpaid again`);
}

const toastUndo: Check = {
  name: "toast-undo",
  needs: ["save-error"],
  async run(run) {
    const { title: monthTitle } = months(run);
    const { page } = await run.actor("owner");
    await open(run, page, "/");
    const sheet = await openLog(page, P3);
    await tap(sheet.getByRole("button", { name: "Save to Sheet" }), "Save to Sheet");
    // The button that opened the sheet is gone with the payment, so focus is on the row.
    await until("focus on the saved row", () => page.evaluate<boolean>(`document.activeElement?.id === "portion-row-p3"`));
    await toast(page, logToastText(P3, 9000, monthTitle));
    await tap(page.getByRole("status").getByRole("button", { name: "Undo", exact: true }), "Undo on the toast");
    await confirmUndo(page, P3);
    await page.reload();
    await ready(page);
    await see(pill(page, P3, "Unpaid"), `${P3} unpaid after a reload`);
  },
};

/** Taps the same place twice, 120 ms apart, as a double tap does. */
async function doubleTap(page: PwPage, locator: PwLocator, what: string): Promise<void> {
  await see(locator, what);
  const box = await locator.first().boundingBox();
  if (box === null) throw new Error(`${what} has no place on the screen`);
  const [x, y] = [box.x + box.width / 2, box.y + box.height / 2];
  await page.mouse.click(x, y);
  await sleep(120);
  await page.mouse.click(x, y);
}

const doubleTaps: Check = {
  name: "double-taps",
  async run(run) {
    const { title: monthTitle } = months(run);
    const { page } = await run.actor("owner");
    await open(run, page, "/");
    const unmoved = async (what: string) => {
      await gone(dialog(page), "the sheet");
      await sleep(600);
      if (new URL(page.url()).pathname !== "/") throw new Error(`A double tap on ${what} went on to ${page.url()}`);
      if (await dialog(page).count()) throw new Error(`A double tap on ${what} opened another sheet`);
    };
    await expand(page, P1);
    await tap(card(page, P1).getByRole("button", { name: "Undo", exact: true }), `Undo on ${P1}`);
    await doubleTap(page, dialog(page).getByRole("button", { name: "Keep", exact: true }), "Keep");
    await unmoved("Keep");
    await tap(page.getByRole("button", { name: new RegExp(`^${escape(monthTitle)}`) }), "the month title");
    await doubleTap(page, dialog(page).getByRole("button", { name: "Close", exact: true }), "Close");
    await unmoved("Close");
    // The bar works again a moment later.
    await tap(page.getByRole("navigation", { name: "Main" }).getByRole("link", { name: "Activity", exact: true }), "the Activity tab");
    await arrive(page, "Activity", (url) => url.pathname === "/activity");
  },
};

const noConnection: Check = {
  name: "no-connection",
  needs: ["two-sheets"],
  async run(run) {
    // The browser writes each request that finds no connection to its console.
    run.expectsHttpError();
    const { page, context } = await run.actor("owner");
    const summary = page.getByRole("region", { name: "Month summary" });
    const refresh = page.getByRole("button", { name: "Refresh", exact: true });
    // A page that was loaded anew, or replaced by the browser's own error page, has lost this.
    const kept = async (what: string) => {
      if (!(await page.evaluate<boolean>("window.__kept === true"))) throw new Error(`The page was not kept: ${what}`);
    };
    let failPages = false;
    let loseAnswer = false;
    const isPage = (url: string) => /^https?:[/][/][^/]+[/]([?]|$)/.test(url);
    await context.route(/^http:[/][/]localhost/, (route) => {
      const { url, head } = { url: route.request().url(), head: route.request().method() === "HEAD" };
      if (failPages && (head || url.includes("_rsc="))) return route.abort();
      // While offline the router asks for the page's headers until they come (next/dist/client/components/offline.js). The server
      // answers with a redirect to ?_rsc, which the policy's upgrade-insecure-requests turns into https: right for the real app,
      // and a dead end on this run's http address. So the question is asked where the redirect leads.
      return route.continue(head && isPage(url) ? { url: `${url}${url.includes("?") ? "&" : "?"}_rsc` } : undefined);
    });
    await context.route(/\/api\/payments$/, async (route) => {
      if (!loseAnswer) return route.continue();
      // The server saves the payment, and the connection goes before its answer is back.
      await route.fetch();
      await context.setOffline(true);
      await route.abort();
    });
    await open(run, page, "/");
    await page.evaluate("window.__kept = true");
    try {
      // Refresh while the browser knows it is offline.
      await context.setOffline(true);
      await see(summary.getByText(/Offline, updated/), "Offline in the summary");
      await tap(refresh, "the refresh button");
      await toast(page, OFFLINE_REFRESH_MESSAGE);
      await sleep(1000);
      await kept("Refresh while offline");
      await context.setOffline(false);
      await see(summary.getByText(/Updated just now/), "Updated just now, back online");
      await kept("back online");
      // Refresh while the browser says it is online and the request fails all the same.
      failPages = true;
      await tap(refresh, "the refresh button, with a connection that fails");
      await sleep(1500);
      await kept("Refresh with a connection that fails");
      failPages = false;
      await until("the refresh to finish once the connection works", async () => (await refresh.getAttribute("aria-busy")) === "false");
      await kept("the refresh that was tried again");
      // The connection goes during a save.
      await expand(page, P3);
      await tap(card(page, P3).getByRole("button", { name: "Undo", exact: true }), `Undo on ${P3}`);
      await confirmUndo(page, P3);
      loseAnswer = true;
      const sheet = await openLog(page, P3);
      await tap(sheet.getByRole("button", { name: "Save to Sheet" }), "Save to Sheet");
      await toast(page, SAVE_UNCONFIRMED);
      await see(card(page, P3).getByText("Not confirmed"), `Not confirmed on ${P3}`);
      await sleep(7000);
      await see(card(page, P3).getByText("Not confirmed"), `Not confirmed on ${P3}, still`);
      await kept("a save that lost its connection");
      loseAnswer = false;
      await context.setOffline(false);
      await gone(card(page, P3).getByText("Not confirmed"), "Not confirmed, back online");
      await see(pill(page, P3, "Paid"), `${P3} Paid, as the Sheet has it`);
      await kept("the look at the Sheet after it");
    } finally {
      await context.setOffline(false);
    }
  },
};

// 7 to 10. Logging, undoing and replacing a payment

const logExisting: Check = {
  name: "log-existing",
  async run(run) {
    const { key, title: monthTitle } = months(run);
    void key;
    const { page } = await run.actor("owner");
    await open(run, page, "/");
    const sheet = await openLog(page, P2);
    const suggested = await sheet.getByLabel("Amount received (₹)").inputValue();
    if (suggested !== "13335") throw new Error(`The suggested amount is ${suggested}, expected 13335`);
    await tap(sheet.getByRole("button", { name: "Save to Sheet" }), "Save to Sheet");
    await toast(page, logToastText(P2, 13335, monthTitle));
    await see(pill(page, P2, "Paid"), `${P2} Paid`);
  },
};

const undo: Check = {
  name: "undo",
  needs: ["log-existing"],
  async run(run) {
    const { title: monthTitle } = months(run);
    const { page } = await run.actor("owner");
    await open(run, page, "/");
    await expand(page, P2);
    await tap(card(page, P2).getByRole("button", { name: "Undo", exact: true }), `Undo on ${P2}`);
    const sheet = dialog(page);
    const asked = undoConfirmationText({ tenant: "Bala", count: 1, amount: 13335 } as Parameters<typeof undoConfirmationText>[0], P2, monthTitle);
    await see(sheet.getByText(asked), "the undo question");
    await tap(sheet.getByRole("button", { name: "Undo payment", exact: true }), "Undo payment");
    await toast(page, undoToastText(P2));
    await see(pill(page, P2, "Unpaid"), `${P2} Pending again`);
  },
};

const duplicateReplace: Check = {
  name: "duplicate-replace",
  needs: ["undo"],
  async run(run) {
    run.expectsHttpError();
    const { title: monthTitle } = months(run);
    const owner = (await run.actor("owner")).page;
    const member = (await run.actor("member")).page;
    // The owner's screen shows the month; then a member logs the same portion on theirs.
    await open(run, owner, "/");
    await see(pill(owner, P2, "Unpaid"), `${P2} Pending for the owner`);
    await open(run, member, "/");
    const theirs = await openLog(member, P2);
    await tap(theirs.getByRole("button", { name: "Save to Sheet" }), "Save to Sheet (member)");
    await toast(member, logToastText(P2, 13335, monthTitle));
    // The owner's screen is out of date: logging the same month warns instead of writing twice.
    const sheet = await openLog(owner, P2);
    await type(sheet.getByLabel("Amount received (₹)"), "13000", "the amount");
    await tap(sheet.getByRole("button", { name: "Save to Sheet" }), "Save to Sheet (owner)");
    await see(sheet.getByText(new RegExp(`already has ${escape(formatRupees(13335))} recorded for ${escape(monthTitle)}`)), "the duplicate warning");
    await tap(sheet.getByRole("button", { name: "Replace amount" }), "Replace amount");
    await toast(owner, replaceToastText(P2, 13000));
    await owner.reload();
    await ready(owner);
    await see(card(owner, P2).getByText(formatRupees(13000), { exact: true }), `${formatRupees(13000)} on ${P2} after a reload`);
  },
};

const farDuplicate: Check = {
  name: "far-duplicate",
  needs: ["undo"],
  async run(run) {
    run.expectsHttpError();
    const { title: monthTitle } = months(run);
    const owner = (await run.actor("owner")).page;
    const member = (await run.actor("member")).page;
    // The owner types a far amount for a new cycle; before it is sent, a member logs the same month.
    await open(run, owner, "/");
    const sheet = await openLog(owner, P2);
    await type(sheet.getByLabel("Amount received (₹)"), "20000", "the amount");
    await open(run, member, "/");
    const theirs = await openLog(member, P2);
    await tap(theirs.getByRole("button", { name: "Save to Sheet" }), "Save to Sheet (member)");
    await toast(member, logToastText(P2, 13335, monthTitle));
    await tap(sheet.getByRole("button", { name: "Save to Sheet" }), "Save to Sheet (owner)");
    await see(sheet.getByText(/the rent for the whole cycle/), "the whole-cycle question");
    await tap(sheet.getByRole("button", { name: /^Yes, use/ }), "Yes, use");
    await see(sheet.getByText(new RegExp(`already has ${escape(formatRupees(13335))} recorded for ${escape(monthTitle)}`)), "the duplicate warning");
    if (await sheet.getByText(/the rent for the whole cycle/).count()) throw new Error("The whole-cycle question is asked again");
    await tap(sheet.getByRole("button", { name: "Replace amount" }), "Replace amount");
    await toast(owner, replaceToastText(P2, 20000));
    await gone(dialog(owner), "the sheet: Replace has no more questions");
    // Back as it was, for the journeys that follow.
    await tap(owner.getByRole("status").getByRole("button", { name: "Undo", exact: true }), "Undo on the toast");
    await confirmUndo(owner, P2);
  },
};

// 10 and 11. A new tenant, and a vacant portion

const newTenant: Check = {
  name: "new-tenant",
  async run(run) {
    const { page } = await run.actor("owner");
    await open(run, page, "/");
    await tap(page.getByRole("button", { name: "New tenant", exact: true }), "New tenant");
    const sheet = dialog(page);
    await see(sheet.getByRole("heading", { name: "New tenant" }), "the New tenant sheet");
    await sheet.locator("select").selectOption({ label: `${P4} (vacant)` });
    await type(sheet.getByLabel("Tenant name"), "Farah", "the tenant's name");
    await type(sheet.getByLabel("Amount received (₹)"), "7000", "the amount");
    await tap(sheet.getByRole("button", { name: "Save to Sheet" }), "Save to Sheet");
    await toast(page, newTenantToastText(P4, "Farah", 7000));
    await see(card(page, P4).getByText(/^Farah · Payment 1\b/), `Farah at payment 1 on ${P4}`);
    await see(pill(page, P4, "Paid"), `${P4} Paid`);
  },
};

const vacant: Check = {
  name: "vacant",
  async run(run) {
    const { key } = months(run);
    const { page } = await run.actor("owner");
    await open(run, page, "/");
    const since = `Vacant since ${formatDay(firstDayOf({ year: Number(key.slice(0, 4)), month: Number(key.slice(5)) }))}.`;
    await see(card(page, P5).getByText(since), `"${since}" on ${P5}`);
    await expand(page, P5);
    await tap(card(page, P5).getByRole("button", { name: "Add tenant" }), `Add tenant on ${P5}`);
    const sheet = dialog(page);
    await see(sheet.getByRole("heading", { name: "New tenant" }), "the New tenant sheet");
    const chosen = await sheet.locator("select").inputValue();
    if (chosen !== "p5") throw new Error(`The sheet chose ${chosen}, expected p5`);
    await tap(sheet.getByRole("button", { name: "Close", exact: true }), "Close");
    await gone(dialog(page), "the sheet");
    // Nothing was saved: after a reload the portion is still vacant.
    await page.reload();
    await ready(page);
    await see(card(page, P5).getByText(since), `${P5} still vacant after a reload`);
  },
};

// A New tenant with a detail on a vacant portion, undone: vacant again, and nobody owes the month.
const undoNewTenant: Check = {
  name: "undo-new-tenant",
  needs: ["vacant"],
  async run(run) {
    const { key } = months(run);
    const { page } = await run.actor("owner");
    await open(run, page, "/");
    const since = `Vacant since ${formatDay(firstDayOf({ year: Number(key.slice(0, 4)), month: Number(key.slice(5)) }))}.`;
    await expand(page, P5);
    await tap(card(page, P5).getByRole("button", { name: "Add tenant" }), `Add tenant on ${P5}`);
    const sheet = dialog(page);
    await type(sheet.getByLabel("Tenant name"), "Farid", "the tenant's name");
    await type(sheet.getByLabel("Amount received (₹)"), "6000", "the amount");
    await tap(sheet.getByText("Tenancy details (optional)"), "Tenancy details");
    await type(sheet.getByLabel("Phone"), "999", "the phone");
    await tap(sheet.getByRole("button", { name: "Save to Sheet" }), "Save to Sheet");
    await toast(page, newTenantToastText(P5, "Farid", 6000));
    await expand(page, P5);
    await tap(card(page, P5).getByRole("button", { name: "Undo", exact: true }), `Undo on ${P5}`);
    await tap(dialog(page).getByRole("button", { name: "Undo payment", exact: true }), "Undo payment");
    await toast(page, undoToastText(P5));
    await see(card(page, P5).getByText(since), `"${since}" on ${P5} again`);
    await page.reload();
    await ready(page);
    await see(card(page, P5).getByText(since), `${P5} vacant after a reload`);
    await open(run, page, "/tenants/p5");
    await see(page.getByText("Did not move in (New tenant undone)", { exact: true }), "Farid as not moved in");
    await see(page.getByText("Farid did not move in: the New tenant was undone.", { exact: true }), "the undo in the History");
  },
};

// 12 and 13. Tenant details, and a move-out

const editTenancy: Check = {
  name: "edit-tenancy",
  async run(run) {
    const { today } = months(run);
    const { page } = await run.actor("owner");
    const was = addDays(today, 30);
    const now = addDays(today, 90);
    await open(run, page, "/");
    await expand(page, P1);
    await tap(page.getByRole("link", { name: new RegExp(`^Details for ${escape(P1)}$`) }), `Details on ${P1}`);
    await arrive(page, "the tenant page", (url) => url.pathname === "/tenants/p1");
    await ready(page);
    const changed = page.getByText("Details changed for Asha.", { exact: true });
    const before = await changed.count();
    await tap(page.getByRole("button", { name: "Edit tenancy details" }), "Edit");
    await type(page.getByLabel("Agreement end"), now, "the agreement end");
    await tap(page.getByRole("button", { name: "Save details" }), "Save details");
    await toast(page, DETAILS_SAVED_TOAST);
    await see(page.locator("dl").getByText(formatDay(now), { exact: true }), `the new date ${formatDay(now)}`);
    await until("a new entry in History", async () => (await changed.count()) === before + 1);
    await see(page.getByText(`Agreement end changed from ${formatDay(was)} to ${formatDay(now)}.`, { exact: true }), "the changed date in History");
  },
};

const moveOut: Check = {
  name: "move-out",
  async run(run) {
    const { today } = months(run);
    const { page } = await run.actor("owner");
    await open(run, page, "/tenants/p3");
    // A date still to come: the form closes, the tenant stays the current tenant and the page says when they move out. Then the
    // date is changed the same way.
    // The first time also records a refund and deductions; the second changes only the date, and the recorded amounts stay.
    for (const [index, date] of [addDays(today, 60), addDays(today, 90)].entries()) {
      await tap(page.getByRole("button", { name: "Move out Chitra" }), "Move out");
      await type(page.getByLabel("Move-out date"), date, "a move-out date still to come");
      if (index === 0) {
        await type(page.getByLabel("Refund (₹)"), "15000", "a refund");
        await type(page.getByLabel("Deductions (₹)"), "5000", "deductions");
      } else {
        // The form opens with both empty and says what blank keeps.
        await see(page.getByText(`Leave blank to keep ${formatRupees(15000)} as recorded.`), "the Refund hint");
        await see(page.getByText(`Leave blank to keep ${formatRupees(5000)} as recorded.`), "the Deductions hint");
      }
      await tap(page.getByRole("button", { name: "Record move-out" }), "Record move-out");
      await toast(page, moveOutToastText("Chitra", P3, date, today));
      await see(page.getByText(`Moves out ${formatDay(date)}`, { exact: true }), `Moves out ${formatDay(date)}`);
      await see(page.getByText(formatRupees(15000), { exact: true }), "the recorded Refund on the card");
      await see(page.getByText(formatRupees(5000), { exact: true }), "the recorded Deductions on the card");
      await until("the Move out form closed and ready again", async () => (await page.getByRole("button", { name: "Move out Chitra" }).count()) === 1 && (await page.getByRole("button", { name: "Record move-out" }).count()) === 0);
    }
    // Cancel move-out: the date goes, the tenant stays, and the form is usable again (a new date can be set).
    const later = addDays(today, 90);
    await tap(page.getByRole("button", { name: "Cancel move-out of Chitra" }), "Cancel move-out");
    // The move-out above recorded a refund and deductions: the confirmation says they stay.
    await see(page.getByText(cancelMoveOutText("Chitra", later, { advanceStatus: null, refund: 15000, deductions: 5000 }), { exact: true }), "the Cancel move-out confirmation");
    await see(page.getByText(CANCEL_MOVE_OUT_KEPT_NOTE), "the recorded amounts stay, said in the confirmation");
    // The longest tenant name in the confirm button wraps: nothing is cut off, at 390 and 320 px.
    for (const width of [390, 320]) {
      await page.setViewportSize({ width, height: 844 });
      const cut = await page.evaluate<string>(`(() => {
        let b = [...document.querySelectorAll("button")].find((x) => x.textContent === "Yes, Chitra stays");
        const own = b;
        b = own.cloneNode(false);
        b.textContent = "Yes, ${LONG_TENANT} stays";
        own.parentElement.insertBefore(b, own);
        const r = b.getBoundingClientRect();
        const out = [];
        if (b.scrollWidth > b.clientWidth + 1) out.push("the label is cut at the sides");
        if (r.left < 0 || r.right > innerWidth) out.push("the button runs off the screen");
        if (document.documentElement.scrollWidth > innerWidth) out.push("the page scrolls sideways");
        b.remove();
        return out.join("; ");
      })()`);
      if (cut !== "") throw new Error(`The Cancel move-out confirm button with the longest name at ${width} px: ${cut}`);
    }
    await page.setViewportSize({ width: PHONE.width, height: PHONE.height });
    await tap(page.getByRole("button", { name: "Yes, Chitra stays" }), "Yes, Chitra stays");
    await toast(page, cancelMoveOutToastText("Chitra"));
    await until("keyboard focus is on a control, not on the page body", () => page.evaluate<boolean>(`document.activeElement !== null && document.activeElement.tagName !== "BODY"`));
    await until("the move-out date gone", async () => (await page.getByText(`Moves out ${formatDay(later)}`, { exact: true }).count()) === 0);
    await until("Cancel move-out gone with the date", async () => (await page.getByRole("button", { name: "Cancel move-out of Chitra" }).count()) === 0);
    await see(page.getByText("Move-out cancelled: Chitra stays.", { exact: true }), "the cancel in the History");
    await tap(page.getByRole("button", { name: "Move out Chitra" }), "Move out");
    await type(page.getByLabel("Move-out date"), addDays(today, 30), "a move-out date again after the cancel");
    await tap(page.getByRole("button", { name: "Record move-out" }), "Record move-out");
    await toast(page, moveOutToastText("Chitra", P3, addDays(today, 30), today));
    await until("the Move out form closed and ready again", async () => (await page.getByRole("button", { name: "Move out Chitra" }).count()) === 1 && (await page.getByRole("button", { name: "Record move-out" }).count()) === 0);
    await tap(page.getByRole("button", { name: "Move out Chitra" }), "Move out");
    await type(page.getByLabel("Move-out date"), today, "today as the move-out date");
    await tap(page.getByRole("button", { name: "Record move-out" }), "Record move-out");
    await toast(page, moveOutToastText("Chitra", P3, today, today));
    // The month the toast names shows the portion vacant.
    const vacantFrom = ymKey(firstVacantMonth(today));
    await open(run, page, vacantFrom === months(run).key ? "/" : `/?month=${vacantFrom}`);
    await see(pill(page, P3, "Vacant"), `${P3} Vacant in ${vacantFrom}`);
  },
};

// 14. The Activity filters

const activityFilters: Check = {
  name: "activity-filters",
  needs: ["duplicate-replace", "new-tenant"],
  async run(run) {
    const { key, today } = months(run);
    const { page } = await run.actor("owner");
    const entry = (action: "Logged" | "Edited" | "Undone", portion: string, tenant: string, amount: number, count: number) =>
      toActivityEntry({ savedAt: new Date().toISOString(), month: key, portion, tenant, amount, count, dateReceived: today, loggedBy: OWNER, action }, OWNER).summary;
    await open(run, page, "/activity");
    // The entries of today's journeys are listed under Today.
    const everything = await text(page);
    for (const sentence of [
      entry("Logged", P2, "Bala", 13335, 1),
      entry("Undone", P2, "Bala", 13335, 1),
      entry("Edited", P2, "Bala", 13000, 1),
      entry("Logged", P4, "Farah", 7000, 1),
    ]) {
      if (!everything.includes(sentence)) throw new Error(`Activity does not list "${sentence}"`);
    }
    const entries = page.locator("section ol > li");
    const group = (name: string) => page.getByRole("group", { name });
    // Undone: only those, and the choice is in the address.
    await tap(group("Show").getByRole("link", { name: "Undone", exact: true }), "the Undone chip");
    await arrive(page, "show=undone in the address", (url) => url.searchParams.get("show") === "undone");
    await until("only Undid entries", async () => {
      const texts = await entries.allInnerTexts();
      return texts.length > 0 && texts.every((entryText) => entryText.includes("Undid"));
    });
    // Then one portion.
    await tap(group("Portion").getByRole("link", { name: P2, exact: true }), `the ${P2} chip`);
    await arrive(page, "the portion in the address", (url) => url.searchParams.get("portion") === P2 && url.searchParams.get("show") === "undone");
    await until(`only ${P2}'s Undid entries`, async () => {
      const texts = await entries.allInnerTexts();
      return texts.length > 0 && texts.every((entryText) => entryText.includes("Undid") && entryText.includes(P2));
    });
    // A portion with no undone entry leaves nothing, and Show everything resets both choices.
    await tap(group("Portion").getByRole("link", { name: P4, exact: true }), `the ${P4} chip`);
    await see(page.getByText("No entries match these filters"), "the empty result");
    await tap(page.getByRole("link", { name: "Show everything" }), "Show everything");
    await arrive(page, "the plain Activity address", (url) => isPlainActivityAddress(url, key));
    await until("every kind and portion chosen again", async () => (await group("Show").getByRole("link", { name: "All", exact: true }).getAttribute("aria-current")) === "true");
    if ((await group("Portion").getByRole("link", { name: "All portions", exact: true }).getAttribute("aria-current")) !== "true") throw new Error("All portions is not chosen again");
  },
};

// 15. Portion settings

const settings: Check = {
  name: "settings",
  async run(run) {
    const { page: owner, context } = await run.actor("owner");
    await open(run, owner, "/more");
    await tap(owner.getByRole("link", { name: /^Portion settings/ }), "Portion settings");
    await arrive(owner, "Portion settings", (url) => url.pathname === "/settings");
    await ready(owner);
    const hike = () => owner.getByRole("group", { name: `Settings for ${P1}` }).getByLabel("Hike at each new cycle (%)");
    if ((await hike().inputValue()) !== "5") throw new Error(`${P1}'s hike is ${await hike().inputValue()}, expected 5`);
    await type(hike(), "6", "the hike");
    await tap(owner.getByRole("button", { name: "Save settings" }), "Save settings");
    await toast(owner, SETTINGS_SAVED_TOAST);
    await owner.reload();
    await ready(owner);
    if ((await hike().inputValue()) !== "6") throw new Error(`After a reload ${P1}'s hike is ${await hike().inputValue()}, expected 6`);
    // A page that was open before a change is refused, says what to do, and shows the new value after doing it.
    const group = (page: PwPage) => page.getByRole("group", { name: `Settings for ${P1}` });
    const old = await context.newPage();
    await open(run, old, "/settings");
    await type(hike(), "7", "the hike");
    await tap(owner.getByRole("button", { name: "Save settings" }), "Save settings");
    await toast(owner, SETTINGS_SAVED_TOAST);
    await type(group(old).getByLabel("Portion name"), "Renamed late", "the portion name");
    await tap(old.getByRole("button", { name: "Save settings" }), "Save settings on the old page");
    await see(old.getByText(/were changed since this page was opened, so nothing was saved/), "the message that the page is out of date");
    await tap(old.getByRole("link", { name: "More", exact: true }), "More");
    await arrive(old, "More", (url) => url.pathname === "/more");
    await tap(old.getByRole("link", { name: /^Portion settings/ }), "Portion settings");
    await arrive(old, "Portion settings", (url) => url.pathname === "/settings");
    await until("the old page shows the new hike", async () => (await group(old).getByLabel("Hike at each new cycle (%)").inputValue()) === "7");
    // A name another portion has is refused beside the field.
    await type(group(old).getByLabel("Portion name"), P5.toUpperCase(), "the name of another portion");
    await tap(old.getByRole("button", { name: "Save settings" }), "Save settings");
    await see(old.getByText(`There is already a portion called "${P5}". Choose a different name.`), "the message about the name");
    await old.close();
    // A member has no Portion settings: the page says whose they are, and shows none.
    const member = (await run.actor("member")).page;
    await open(run, member, "/settings");
    await see(member.getByText("Portion settings are for the owner."), "the notice that the settings are the owner's");
    if (await member.getByRole("button", { name: "Save settings" }).count()) throw new Error("A member is shown the settings form");
  },
};

// 16. The longest names, at phone width

const longNames: Check = {
  name: "long-names",
  async run(run) {
    const { page } = await run.actor("owner");
    // The longest portion name, through Portion settings, and the longest tenant name, through New tenant.
    await open(run, page, "/settings");
    await type(page.getByRole("group", { name: `Settings for ${P1}` }).getByLabel("Portion name"), LONG_PORTION, "the portion name");
    await tap(page.getByRole("button", { name: "Save settings" }), "Save settings");
    await toast(page, SETTINGS_SAVED_TOAST);
    await open(run, page, "/");
    await expand(page, P5);
    await tap(card(page, P5).getByRole("button", { name: "Add tenant" }), `Add tenant on ${P5}`);
    const sheet = dialog(page);
    await see(sheet.getByRole("heading", { name: "New tenant" }), "the New tenant sheet");
    await type(sheet.getByLabel("Tenant name"), LONG_TENANT, "the tenant's name");
    await type(sheet.getByLabel("Amount received (₹)"), "5100", "the amount");
    await tap(sheet.getByRole("button", { name: "Save to Sheet" }), "Save to Sheet");
    await toast(page, newTenantToastText(P5, LONG_TENANT, 5100));
    // None of the screens that name them runs off the side of the phone.
    for (const [address, shows] of [
      ["/", [LONG_PORTION, LONG_TENANT]],
      ["/tenants/p1", [LONG_PORTION]],
      ["/tenants/p5", [P5, LONG_TENANT]],
      ["/year", [LONG_PORTION]],
      // (the agreement of the first portion was moved out of the alert window by edit-tenancy)
      ["/alerts", []],
      ["/overdue", []],
      ["/activity", []],
      ["/settings", []],
    ] as Array<[string, string[]]>) {
      await open(run, page, address);
      const width = await page.evaluate<number>("document.documentElement.scrollWidth");
      if (width > PHONE_WIDTH) throw new Error(`${address} is ${width} px wide with the longest names, wider than the ${PHONE_WIDTH} px screen`);
      const shown = await text(page);
      for (const name of shows) if (!shown.includes(name)) throw new Error(`${address} does not show "${name}"`);
    }
  },
};

export const CHECKS: readonly Check[] = [
  loadError,
  sweep,
  signin,
  tabBar,
  backKeepsMonth,
  monthSwitch,
  rowsAndChips,
  refreshButton,
  narrowPhone,
  reports,
  overdueState,
  appearance,
  saveError,
  toastUndo,
  doubleTaps,
  twoSheets,
  lateMonth,
  noConnection,
  logExisting,
  undo,
  farDuplicate,
  duplicateReplace,
  newTenant,
  vacant,
  undoNewTenant,
  editTenancy,
  moveOut,
  activityFilters,
  settings,
  longNames,
];
