import { createElement, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mountMonth } from "../support/mount";
import { deriveMonthView } from "@/lib/domain/month-view";
import { formatRupees } from "@/lib/format";
import { baseRows, PORTIONS } from "../support/fixtures";
import { PORTION_NAMES } from "../support/names";

// The month screen with its sheets and toasts, used as a person uses it: what a tap does, not how the code reads.

vi.mock("next/navigation", () => {
  const router = { refresh: () => {}, push: () => {}, replace: () => {}, back: () => {} };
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
let sent: Array<{ url: string; body: Record<string, unknown> }>;

beforeEach(() => {
  vi.useFakeTimers();
  answers = [];
  sent = [];
  vi.stubGlobal("fetch", async (url: string, init: { body: string }) => {
    sent.push({ url, body: JSON.parse(init.body) });
    if (answers.length === 0) throw new TypeError("Failed to fetch");
    const answer = answers.shift();
    return { ok: true, status: 200, json: async () => answer };
  });
  screen = mountMonth("2026-10", "2026-10-05");
});
afterEach(async () => {
  await screen.unmount();
  vi.unstubAllGlobals();
  vi.useRealTimers();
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
