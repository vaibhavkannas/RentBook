import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { deriveMonthView } from "@/lib/domain/month-view";
import type { MonthView, PortionCard } from "@/lib/domain/types";
import { parseSchedule } from "@/lib/sheets/schedule";
import { baseSchedule, PORTIONS, TOTAL_HEADER } from "../support/fixtures";

// A cell of the Schedule that is text where a number belongs: the month reads as unpaid, so the screens that say so also say which
// cell to fix. And a rent with a fraction: the sheet offers a whole rupee, which is what it saves.

vi.mock("next/navigation", () => ({
  useRouter: () => ({ replace: vi.fn(), push: vi.fn(), refresh: vi.fn(), back: vi.fn() }),
  usePathname: () => "/",
  useSearchParams: () => new URLSearchParams(),
  redirect: (to: string) => {
    throw new Error(`redirect:${to}`);
  },
}));
const mocks = vi.hoisted(() => ({ loadPageSnapshot: vi.fn() }));
vi.mock("@/lib/server/auth-guard", () => ({ getViewer: async () => ({ email: "member@example.com", isOwner: false }) }));
vi.mock("@/lib/server/context", () => ({ getSheetsContext: () => ({}) }));
vi.mock("@/lib/server/freshness", () => ({ loadPageSnapshot: mocks.loadPageSnapshot }));

import OverduePage from "@/app/overdue/page";
import MonthScreen from "@/components/MonthScreen";
import PaymentSheet from "@/components/PaymentSheet";
import { buildPaymentRequest } from "@/lib/payment-request";

const SEP = { year: 2026, month: 9 };
const snapshotOf = (change: (grid: unknown[][]) => void) => {
  const grid = baseSchedule();
  change(grid);
  return { portions: PORTIONS, tenancies: [], ...parseSchedule(grid, PORTIONS, TOTAL_HEADER) };
};
const textIn = (html: string) => html.replace(/<[^>]+>/g, "");
const D5 = "Cell D5 in your Schedule is not a plain number, so September 2026 shows as unpaid. Fix it in the Sheet.";

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-10-17T06:30:00Z") });
  return () => vi.useRealTimers();
});

describe("a text amount on the screens", () => {
  const monthScreen = (views: Record<string, MonthView>, monthKey = "2026-09") =>
    textIn(renderToStaticMarkup(createElement(MonthScreen, { monthKey, currentKey: "2026-10", today: "2026-10-17", renderedAt: Date.now(), views, attention: null, problem: null })));
  const viewOf = (snapshot: ReturnType<typeof snapshotOf>) => deriveMonthView(snapshot.rows, snapshot.portions, SEP, snapshot.tenancies, snapshot.cellsToFix);
  const overdue = async () => textIn(renderToStaticMarkup(await OverduePage()));

  it("is told on the month it is in", () => {
    expect(monthScreen({ "2026-09": viewOf(snapshotOf((grid) => (grid[4][3] = "5,450"))) })).toContain(D5);
  });

  it("is told on the Overdue page", async () => {
    mocks.loadPageSnapshot.mockResolvedValue(snapshotOf((grid) => (grid[4][3] = "5,450")));
    expect(await overdue()).toContain(D5);
  });

  it("names every cell in one sentence", () => {
    const out = monthScreen({ "2026-09": viewOf(snapshotOf((grid) => ([grid[4][2], grid[4][3], grid[4][6]] = ["3", "5,450", "x1"]))) });
    expect(out).toContain("Cells C5, D5 and G5 in your Schedule are not plain numbers, so September 2026 shows as unpaid. Fix them in the Sheet.");
  });

  it("is not told on a clean Sheet, or for a month that has its entry on another row", async () => {
    const clean = snapshotOf(() => {});
    mocks.loadPageSnapshot.mockResolvedValue(clean);
    expect(await overdue()).not.toContain("in your Schedule");
    expect(monthScreen({ "2026-09": viewOf(clean) })).not.toContain("in your Schedule");
    const twice = snapshotOf((grid) => {
      grid.push([...grid[4]]);
      grid[4][3] = "5,450";
    });
    expect(viewOf(twice)).not.toHaveProperty("cellsToFix");
  });
});

describe("a rent with a fraction", () => {
  const view = (schedule: unknown[][], month = SEP): PortionCard =>
    deriveMonthView(parseSchedule(schedule, PORTIONS, TOTAL_HEADER).rows, PORTIONS, month).cards[0];
  const half = () => {
    const grid = baseSchedule();
    grid[3][3] = grid[4][3] = 5450.5;
    return grid;
  };
  const amountIn = (mode: "log" | "edit", card: PortionCard) => {
    const html = renderToStaticMarkup(
      createElement(PaymentSheet, { mode, monthKey: "2026-10", monthLabel: "October 2026", cards: [card], initialPortionId: "p1", defaultDate: "2026-10-05", onClose: () => {} }),
    );
    return /inputMode="numeric"[^>]*value="([^"]*)"|value="(\d[\d.]*)"/i.exec(html)?.slice(1).find((value) => value !== undefined);
  };

  it("is offered as a whole rupee, the same as the Overdue list counts", () => {
    const card = view(half(), { year: 2026, month: 10 });
    expect(card.next!.suggestedAmount).toBe(5450.5);
    expect(amountIn("log", card)).toBe("5451");
  });

  it("is offered as a whole rupee to edit, and the edit is still checked against the exact amount in the Sheet", () => {
    const card = view(half());
    expect(amountIn("edit", card)).toBe("5451");
    const request = buildPaymentRequest({ mode: "edit", monthKey: "2026-09", portionId: "p1", amountText: "5451", dateReceived: "2026-10-05", tenantName: "", confirmedReplace: false, seenEntry: card.entry! });
    expect(request).toMatchObject({ ok: true, body: { amount: 5451, expected: { amount: 5450.5 } } });
  });
});
