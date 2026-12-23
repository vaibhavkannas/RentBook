import { createElement, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mountMonth } from "../support/mount";
import { act } from "react";
import { setVisible, tellWindow } from "../support/dom";
import { deriveMonthView } from "@/lib/domain/month-view";
import { unavailable } from "@/lib/errors";
import { formatRupees } from "@/lib/format";
import { OFFLINE_MESSAGE, SAVE_UNCONFIRMED, UNDO_UNCONFIRMED } from "@/lib/request-copy";
import { OFFLINE_REFRESH_MESSAGE } from "@/lib/safe-refresh";
import { TAP_GUARD_MS } from "@/lib/tap-guard";
import { baseRows, PORTIONS } from "../support/fixtures";
import { PORTION_NAMES } from "../support/names";

// The month screen with its sheets and toasts, used as a person uses it: what a tap does, not how the code reads.

const refresh = vi.hoisted(() => vi.fn());
vi.mock("next/navigation", () => {
  const router = { refresh, push: () => {}, replace: () => {}, back: () => {} };
  return { useRouter: () => router, usePathname: () => "/", useSearchParams: () => new URLSearchParams() };
});
vi.mock("next/link", () => ({ default: ({ children }: { children?: ReactNode }) => createElement("a", null, children) }));

const OCT = { year: 2026, month: 10 };
const [P1, P2] = PORTION_NAMES;
type Later = Parameters<typeof baseRows>;
const views = (...later: Later) => ({ "2026-10": deriveMonthView(baseRows(...later), PORTIONS, OCT) });
const SAVED = { ok: true, logWritten: true };

let screen: ReturnType<typeof mountMonth>;
/** What the server answers, in turn, and what it was sent. With no answer left the request fails. */
let answers: unknown[];
let online: boolean;
/** While set, no answer comes until it is resolved. */
let gate: Promise<void> | null = null;
let sent: Array<{ url: string; body: Record<string, unknown> }>;

beforeEach(() => {
  vi.useFakeTimers();
  answers = [];
  sent = [];
  refresh.mockReset();
  online = true;
  vi.stubGlobal("navigator", { get onLine() { return online; } });
  vi.stubGlobal("fetch", async (url: string, init: { body: string }) => {
    sent.push({ url, body: JSON.parse(init.body) });
    if (gate) await gate;
    if (answers.length === 0) throw new TypeError("Failed to fetch");
    const answer = answers.shift();
    return { ok: true, status: 200, json: async () => answer };
  });
  screen = mountMonth("2026-10", "2026-10-05");
});
afterEach(async () => {
  await screen.unmount();
  await wait(TAP_GUARD_MS);
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const wait = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));
/** The connection goes, or comes back and the browser says so. */
const connection = (on: boolean) =>
  act(async () => {
    online = on;
    tellWindow(on ? "online" : "offline");
  });

/** Logs a payment with the amount that is suggested, or the one given. */
async function log(portion: string, amount?: string) {
  await screen.press(screen.card(portion), "Log payment");
  if (amount !== undefined) await screen.type(screen.field("Amount received"), amount);
  await screen.press(screen.sheet(), "Save to Sheet");
}

describe("a card changed twice before the page has loaded again", () => {
  it("stays paid, with the new amount, when a payment just logged is edited", async () => {
    await screen.draw(views());
    answers = [SAVED, SAVED];
    await log(P1);
    await screen.press(screen.card(P1), "Edit amount");
    await screen.type(screen.field("Amount received"), "5000");
    await screen.press(screen.sheet(), "Save to Sheet");
    expect(screen.card(P1).textContent).toContain("Paid");
    expect(screen.card(P1).textContent).toContain(formatRupees(5000));
  });

  it("offers the hike again after the undo of a mistyped one, and still asks about an amount far from it", async () => {
    await screen.draw(views([2026, 10, [null, ["Bala", 1, 1333]]]));
    answers = [SAVED];
    await screen.press(screen.card(P2), "Undo");
    await screen.press(screen.sheet(), "Undo payment");
    await screen.press(screen.card(P2), "Log payment");
    expect(screen.field("Amount received").value).toBe("13335");
    await screen.type(screen.field("Amount received"), "1333");
    await screen.press(screen.sheet(), "Save to Sheet");
    expect(screen.sheetText()).toContain(`the rent for the whole cycle: ${formatRupees(1333)} (suggested ${formatRupees(13335)})`);
    expect(sent).toHaveLength(1);
  });
});

describe("the month's figures while a change waits for the page", () => {
  const due = () => screen.summary();

  it("follow the rent of a cycle's first payment and of a new tenant, and are the server's own as soon as they arrive", async () => {
    await screen.draw(views());
    answers = [SAVED, SAVED];
    await log(P2, "13340");
    expect(due()).toContain(`of ${formatRupees(5450 + 13340 + 9000 + 5100)}`);
    // The data asked for after the save ends the change at once, and does not wait for the cap: another person has edited it since.
    await screen.draw(views([2026, 10, [null, ["Bala", 1, 13400]]]));
    expect(due()).toContain(`of ${formatRupees(5450 + 13400 + 9000 + 5100)}`);
    expect(screen.card(P2).textContent).toContain(formatRupees(13400));
  });
});

describe("Undo on the toast of a payment that was logged", () => {
  it("opens the undo question for the payment that was just saved, and undoes that one", async () => {
    await screen.draw(views());
    answers = [SAVED, SAVED];
    await log(P1);
    await screen.press(screen.toast(), "Undo");
    expect(screen.sheetText()).toContain("Undo payment?");
    await screen.press(screen.sheet(), "Undo payment");
    expect(sent[1]).toMatchObject({ url: "/api/payments/undo", body: { portionId: "p1", expected: { tenant: "Asha", count: 4, amount: 5450 } } });
    expect(screen.card(P1).textContent).toContain("Pending");
  });

  it("still does after the page has loaded again", async () => {
    await screen.draw(views());
    answers = [SAVED];
    await log(P1);
    await screen.draw(views([2026, 10, [["Asha", 4, 5450]]]));
    await screen.press(screen.toast(), "Undo");
    expect(screen.sheetText()).toContain("Undo payment?");
  });

  it("says so when the payment is gone by then, and is not offered once the month screen has gone", async () => {
    await screen.draw(views());
    answers = [SAVED, SAVED];
    await log(P1);
    await screen.draw(views());
    await screen.press(screen.toast(), "Undo");
    expect(screen.sheetText()).toBe("");
    expect(screen.toast().textContent).toContain("can't be undone any more");
    await log(P1);
    await screen.draw(null);
    expect(screen.toast().textContent).toContain("logged for October 2026");
    expect(screen.has(screen.toast(), "Undo")).toBe(false);
  });

  it("is not offered for a payment answered after the month screen has gone", async () => {
    await screen.draw(views());
    answers = [SAVED];
    let release = () => {};
    gate = new Promise((resolve) => (release = resolve));
    await log(P1);
    await screen.draw(null);
    gate = null;
    await act(async () => release());
    await wait(0);
    expect(screen.toast().textContent).toContain("logged for October 2026");
    expect(screen.has(screen.toast(), "Undo")).toBe(false);
  });
});

describe("a far amount in a month someone else has just logged", () => {
  const taken = { ok: false, error: { code: "conflict", message: "x", details: { existingTenant: "Bala", existingCount: 1, existingAmount: 13335 } } };

  it("shows the payment that is there, not the whole-cycle question again, and Replace saves with no more questions", async () => {
    await screen.draw(views());
    answers = [taken, SAVED];
    await log(P2, "20000");
    await screen.press(screen.sheet(), /^Yes, use/);
    expect(screen.sheetText()).toContain(`already has ${formatRupees(13335)} recorded`);
    expect(screen.sheetText()).not.toContain("whole cycle");
    await screen.press(screen.sheet(), "Replace amount");
    expect(sent).toHaveLength(2);
    expect(sent[1].body).toMatchObject({ amount: 20000, overwrite: true, expected: { tenant: "Bala", count: 1, amount: 13335 } });
    expect(screen.sheetText()).toBe("");
    expect(screen.card(P2).textContent).toContain(formatRupees(20000));
  });

  it("comes back to the form after a failure, and asks again only about another amount", async () => {
    await screen.draw(views());
    answers = [{ ok: false, error: { code: "unavailable", message: unavailable().message } }, SAVED];
    await log(P2, "20000");
    await screen.press(screen.sheet(), /^Yes, use/);
    await screen.press(screen.toast(), "Try again");
    expect(screen.field("Amount received").value).toBe("20000");
    await screen.type(screen.field("Amount received"), "21000");
    await screen.press(screen.sheet(), "Save to Sheet");
    expect(screen.sheetText()).toContain(`whole cycle: ${formatRupees(21000)}`);
    await screen.press(screen.sheet(), "Change amount");
    await screen.type(screen.field("Amount received"), "20000");
    await screen.press(screen.sheet(), "Save to Sheet");
    expect(sent).toHaveLength(2);
  });
});

describe("a save nobody can confirm", () => {
  const unclear: Array<[string, unknown[]]> = [
    ["no answer", []],
    ["the server's own code for it", [{ ok: false, error: { code: "unconfirmed", message: "x" } }]],
    ["an answer that says so", [{ ok: false, error: { code: "unavailable", message: "x", details: { unconfirmed: true } } }]],
  ];
  it.each(unclear)("stays on the card, marked, and is looked up, not put back or tried again: %s", async (_what, given) => {
    await screen.draw(views());
    answers = [...given];
    await log(P1);
    expect(screen.toast().textContent).toContain(SAVE_UNCONFIRMED);
    expect(screen.has(screen.toast(), "Try again")).toBe(false);
    expect(screen.card(P1).textContent).toContain("Paid");
    expect(screen.card(P1).textContent).toContain("Not confirmed");
    await expect(screen.press(screen.card(P1), "Undo")).rejects.toThrow("disabled");
    expect(refresh).toHaveBeenCalledTimes(1);
    await screen.press(screen.toast(), "Check");
    expect(refresh).toHaveBeenCalledTimes(2);
    // The data shows the truth: here it had not saved.
    await screen.draw(views());
    expect(screen.card(P1).textContent).toContain("Pending");
    expect(screen.card(P1).textContent).not.toContain("Not confirmed");
  });

  it.each(unclear)("is the same for an undo: %s", async (_what, given) => {
    await screen.draw(views([2026, 10, [["Asha", 4, 5450]]]));
    answers = [...given];
    await screen.press(screen.card(P1), "Undo");
    await screen.press(screen.sheet(), "Undo payment");
    expect(screen.toast().textContent).toContain(UNDO_UNCONFIRMED);
    expect(screen.has(screen.toast(), "Try again")).toBe(false);
    expect(screen.card(P1).textContent).toContain("PendingNot confirmed");
    await screen.draw(views([2026, 10, [["Asha", 4, 5450]]]));
    expect(screen.card(P1).textContent).toContain("Paid");
  });

  it("waits for the connection when it went during the save, however long, and is looked up then", async () => {
    await screen.draw(views());
    let release = () => {};
    gate = new Promise((resolve) => (release = resolve));
    await log(P1);
    await connection(false);
    gate = null;
    await act(async () => release());
    await wait(0);
    expect(screen.toast().textContent).toContain(SAVE_UNCONFIRMED);
    await screen.press(screen.toast(), "Check");
    expect(screen.toast().textContent).toContain(OFFLINE_REFRESH_MESSAGE);
    await wait(60_000);
    expect(refresh).not.toHaveBeenCalled();
    expect(screen.card(P1).textContent).toContain("Not confirmed");
    await connection(true);
    expect(refresh).toHaveBeenCalledTimes(1);
    await screen.draw(views([2026, 10, [["Asha", 4, 5450]]]));
    expect(screen.card(P1).textContent).toContain("Paid");
    expect(screen.card(P1).textContent).not.toContain("Not confirmed");
  });

  it("is not in doubt when nothing was sent: the card goes back and Try again is offered", async () => {
    await screen.draw(views());
    await connection(false);
    await log(P1);
    expect(screen.toast().textContent).toContain(OFFLINE_MESSAGE);
    expect(screen.card(P1).textContent).toContain("Pending");
    expect(screen.has(screen.toast(), "Try again")).toBe(true);
  });
});

describe("with no connection", () => {
  it("Refresh says so and keeps the page, and the figures are loaded once when the connection is back", async () => {
    await screen.draw(views());
    await connection(false);
    expect(screen.summary()).toContain("Offline, updated just now");
    await screen.pressIcon("Refresh");
    await screen.pressIcon("Refresh");
    expect(refresh).not.toHaveBeenCalled();
    expect(screen.toast().textContent).toContain(OFFLINE_REFRESH_MESSAGE);
    await connection(true);
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(screen.summary()).not.toContain("Offline");
    await connection(true);
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it("coming back to the app after a while keeps the page too, without a word", async () => {
    await screen.draw(views());
    await connection(false);
    setVisible(false);
    await wait(61_000);
    await act(async () => setVisible(true));
    expect(refresh).not.toHaveBeenCalled();
    expect(screen.toast().textContent).toBe("");
    await connection(true);
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it("a refresh that is under way when the month is switched does not say Updating for ever", async () => {
    refresh.mockReturnValue(new Promise(() => {}));
    await screen.draw({ ...views(), "2026-09": deriveMonthView(baseRows(), PORTIONS, { year: 2026, month: 9 }) });
    await screen.pressIcon("Refresh");
    expect(screen.summary()).toContain("Updating");
    await screen.pressIcon("Previous month");
    await wait(5000);
    await screen.pressIcon("This month");
    expect(screen.summary()).not.toContain("Updating");
  });
});

describe("when a sheet closes", () => {
  it("covers the page for a moment, so the second tap of a double tap presses nothing", async () => {
    await screen.draw(views([2026, 10, [["Asha", 4, 5450]]]));
    expect(screen.tapGuard()).toBeNull();
    await screen.press(screen.card(P1), "Undo");
    expect(screen.tapGuard()).toBeNull();
    await screen.press(screen.sheet(), "Keep");
    expect(screen.tapGuard()).not.toBeNull();
    await wait(TAP_GUARD_MS - 1);
    expect(screen.tapGuard()).not.toBeNull();
    await wait(1);
    expect(screen.tapGuard()).toBeNull();
    // the same when a save takes the sheet away
    answers = [SAVED];
    await screen.press(screen.card(P1), "Undo");
    await screen.press(screen.sheet(), "Undo payment");
    expect(screen.tapGuard()).not.toBeNull();
  });

  const row = (name: string) => screen.card(name).all().find((element) => element.hasAttribute("aria-expanded"));

  it("gives focus to the row of the portion when the button that opened it has gone or is locked", async () => {
    await screen.draw(views());
    answers = [SAVED, SAVED, SAVED];
    await log(P1);
    expect(screen.focused()).toBe(row(P1));
    await screen.press(screen.card(P1), "Edit amount");
    await screen.type(screen.field("Amount received"), "5000");
    await screen.press(screen.sheet(), "Save to Sheet");
    expect(screen.focused()).toBe(row(P1));
    await screen.press(screen.card(P1), "Undo");
    await screen.press(screen.sheet(), "Undo payment");
    expect(screen.focused()).toBe(row(P1));
  });
});
