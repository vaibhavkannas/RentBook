import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { PortionCard } from "@/lib/domain/types";

// Smoke tests for the client components: their first render, as the server produces it. They check what a
// person (or a screen reader) finds on the page before anything is clicked. The logic is tested elsewhere.

const nav = vi.hoisted(() => ({ pathname: "/tenants/p1", search: "" }));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: vi.fn(), back: vi.fn(), replace: vi.fn(), push: vi.fn() }),
  usePathname: () => nav.pathname,
  useSearchParams: () => new URLSearchParams(nav.search),
}));

import TenantsLoading from "@/app/tenants/[portionId]/loading";
import ExitGuard from "@/components/ExitGuard";
import MoveOutForm from "@/components/MoveOutForm";
import PaymentSheet from "@/components/PaymentSheet";
import PortionBoard from "@/components/PortionBoard";
import { ToastProvider } from "@/components/ui/Toast";
import TenancyForm from "@/components/TenancyForm";
import { emptyMoveOutForm, emptyTenancyForm } from "@/lib/tenancy-input";
import { buttonClasses, CARD, pillClasses } from "@/lib/ui-classes";
import { smallTargets, unpressedTargets } from "../support/tap-targets";

function card(overrides: Partial<PortionCard> = {}): PortionCard {
  return {
    portionId: "p1",
    name: "Ground floor",
    cycleLength: 11,
    status: "pending",
    entry: null,
    next: { tenant: "Asha", count: 4, suggestedAmount: 10000, previousAmount: 10000, startsNewCycle: false },
    rentReference: 10000,
    rentDifference: null,
    undoBlockedReason: null,
    tenancy: null,
    ...overrides,
  };
}

const SUMMARY = {
  id: "t-1",
  phone: "98765 43210",
  moveIn: "2026-01-15",
  agreementEnd: "2027-03-15",
  advance: 20000,
  advanceStatus: "Held" as const,
  updatedAt: "2026-01-15T05:00:00.000Z",
};

const html = (element: Parameters<typeof renderToStaticMarkup>[0]) => renderToStaticMarkup(element);

function board(cards: PortionCard[]) {
  return html(
    createElement(PortionBoard, { monthKey: "2026-10", cards, defaultDate: "2026-10-05" }),
  );
}

beforeEach(() => {
  nav.pathname = "/tenants/p1";
  nav.search = "";
});

describe("PortionBoard", () => {
  it("shows the chips and a Details link on a card whose tenant has details", () => {
    const out = board([card({ tenancy: SUMMARY })]);
    expect(out).toContain("Advance ₹ 20,000 held");
    expect(out).toContain("Agreement ends 15 Mar 2027");
    expect(out).toContain('href="/tenants/p1?month=2026-10"');
    expect(out).toContain('aria-label="Details for Ground floor"');
    expect(out).not.toContain("Add details");
  });

  it("shows only an Add details link when the tenant has no details", () => {
    const out = board([card({ tenancy: null })]);
    expect(out).toContain('aria-label="Add details for Ground floor"');
    expect(out).toContain('href="/tenants/p1?month=2026-10"');
    expect(out).not.toContain("Advance");
    expect(out).not.toContain("Agreement ends");
  });

  it("shows a Details link and no chips for details that have nothing to show on the card", () => {
    const out = board([card({ tenancy: { ...SUMMARY, advance: null, advanceStatus: null, agreementEnd: "" } })]);
    expect(out).toContain('aria-label="Details for Ground floor"');
    expect(out).not.toContain("Advance");
  });

  it("works for a paid card too", () => {
    const paid = card({
      status: "paid",
      entry: { tenant: "Asha", count: 3, amount: 10000 },
      next: null,
      tenancy: SUMMARY,
    });
    expect(board([paid])).toContain('href="/tenants/p1?month=2026-10"');
  });

  it("shows neither chips nor a link on a card with no tenant", () => {
    const out = board([card({ status: "needs-tenant", next: null })]);
    expect(out).toContain("No tenant recorded yet.");
    expect(out).not.toContain("/tenants/");
    expect(out).not.toContain("details");
  });

  it("carries the month the card is shown in, so the tenant page can lead back to it", () => {
    const other = html(
      createElement(PortionBoard, { monthKey: "2026-09", cards: [card()], defaultDate: "2026-09-05" }),
    );
    expect(other).toContain('href="/tenants/p1?month=2026-09"');
    expect(other).not.toContain("2026-10");
    // a portion id is encoded in the path, and the month comes after it
    const encoded = board([card({ portionId: "first floor/2" })]);
    expect(encoded).toContain('href="/tenants/first%20floor%2F2?month=2026-10"');
  });

  it("draws the amount in the row, in the display face with figures of one width, and again among the facts", () => {
    const out = board([card()]);
    expect(out).toContain('<span class="whitespace-nowrap font-display font-semibold tabular-nums">₹\u00a010,000</span>');
    expect(out).toContain('<dd class="font-display font-semibold tabular-nums">₹\u00a010,000</dd>');
  });

  it("gives the link a tap target of at least 44 px", () => {
    expect(board([card()])).toMatch(/<a [^>]*class="[^"]*min-h-11[^"]*"/);
  });
});

describe("PortionBoard: an agreement that has ended", () => {
  const boardOn = (day: string, agreementEnd: string) =>
    html(
      createElement(PortionBoard, {
        monthKey: "2026-10",
       
        cards: [card({ tenancy: { ...SUMMARY, agreementEnd } })],
        defaultDate: day,
      }),
    );

  it("says the agreement ended, with its date, once the day has gone by", () => {
    expect(boardOn("2026-10-17", "2026-10-05")).toContain("Agreement ended 5 Oct 2026");
  });

  it("still says it ends on the day itself, and before", () => {
    expect(boardOn("2026-10-05", "2026-10-05")).toContain("Agreement ends 5 Oct 2026");
    expect(boardOn("2026-10-04", "2026-10-05")).toContain("Agreement ends 5 Oct 2026");
    expect(boardOn("2026-10-17", "2026-10-05")).not.toContain("Agreement ends");
  });
});

describe("PortionBoard on the shared pieces", () => {
  const paid = card({ status: "paid", entry: { tenant: "Asha", count: 3, amount: 10000 }, next: null, tenancy: SUMMARY });

  it("draws each portion as a row of a list, and the status as a Pill in the tone of its colour", () => {
    expect(board([card()])).toMatch(/<li class="overflow-hidden rounded-card border [^"]*bg-surface[^"]*">/);
    expect(board([card()])).not.toContain(`<article class="${CARD}">`);
    expect(board([card()])).toContain(`<span class="${pillClasses("warn")}">Pending</span>`);
    expect(board([paid])).toContain(`<span class="${pillClasses("success")}">Paid</span>`);
    // deliberate (3-9): the "No tenant" pill is now "Vacant", for a portion that never had a tenant as for one whose tenant left
    expect(board([card({ status: "needs-tenant", next: null })])).toContain(`<span class="${pillClasses("neutral")}">Vacant</span>`);
  });

  it("draws the tenancy chips as neutral Pills", () => {
    const out = board([card({ tenancy: SUMMARY })]);
    expect(out).toContain(`<span class="${pillClasses("neutral")}">Advance ₹ 20,000 held</span>`);
    expect(out).toContain(`<span class="${pillClasses("neutral")}">Agreement ends 15 Mar 2027</span>`);
  });

  it("draws the buttons with Button: Log payment primary, Edit amount secondary, Undo as red text, New tenant secondary and wide", () => {
    expect(board([card()])).toContain(`class="${buttonClasses("primary", "md")} flex-1 basis-36">Log payment</button>`);
    const out = board([paid]);
    expect(out).toContain(`class="${buttonClasses("secondary", "md")} flex-1 basis-28">Edit amount</button>`);
    expect(out).toContain(`class="${buttonClasses("dangerText", "md")}">Undo</button>`);
    expect(board([card()])).toContain(`class="${buttonClasses("secondary", "md")} w-full">New tenant</button>`);
    expect(board([card({ status: "needs-tenant", next: null })])).toContain(
      `class="${buttonClasses("primary", "md")} flex-1 basis-36">Add tenant</button>`,
    );
  });

  it("none of its buttons submits a form", () => {
    expect(board([card()])).not.toContain('type="submit"');
  });
});

describe("PortionBoard: a portion with no tenant", () => {
  const vacant = (overrides: Partial<PortionCard> = {}) =>
    card({
      status: "vacant",
      entry: null,
      next: null,
      rentReference: null,
      vacancy: { since: "2026-10-20", previousTenant: "Asha" },
      ...overrides,
    });

  it("shows a vacant card with a neutral Vacant pill, since when and who moved out", () => {
    const out = board([vacant({ vacancy: { since: "2026-10-01", previousTenant: "Asha" } })]);
    expect(out).toContain(`<span class="${pillClasses("neutral")}">Vacant</span>`);
    expect(out).toContain("Vacant since 1 Oct 2026. Asha moved out.");
    expect(out).not.toContain("No tenant recorded yet.");
  });

  it("says a move-out that has not come yet in the future tense", () => {
    const out = html(
      createElement(PortionBoard, { monthKey: "2026-11", cards: [vacant()], defaultDate: "2026-10-19" }),
    );
    expect(out).toContain("Asha will move out on 20 Oct 2026.");
    expect(out).not.toContain("Asha moved out.");
  });

  it("shows no rent, no tenant line, no details link and no Log payment on a vacant card", () => {
    const out = board([vacant()]);
    expect(out).not.toContain("₹");
    expect(out).not.toContain("Payment ");
    expect(out).not.toContain("Log payment");
    expect(out).not.toContain("Edit amount");
    expect(out).not.toContain("Undo");
    expect(out).not.toContain("Add details");
    expect(out).not.toContain("than rent");
  });

  it("links a vacant card to the past tenants of the portion, keeping the month, at least 44 px tall", () => {
    const out = board([vacant()]);
    expect(out).toMatch(
      /<a [^>]*href="\/tenants\/p1\?month=2026-10"[^>]*>Past tenants<\/a>/,
    );
    expect(out).toContain('aria-label="Past tenants of Ground floor"');
    expect(out).toMatch(/<a [^>]*aria-label="Past tenants of Ground floor"[^>]*class="[^"]*min-h-11[^"]*"|<a [^>]*class="[^"]*min-h-11[^"]*"[^>]*aria-label="Past tenants of Ground floor"/);
    const other = html(
      createElement(PortionBoard, { monthKey: "2026-12", cards: [vacant({ portionId: "first floor/2" })], defaultDate: "2026-12-05" }),
    );
    expect(other).toContain('href="/tenants/first%20floor%2F2?month=2026-12"');
  });

  it("gives a vacant card an Add tenant button, as a card that never had a tenant has", () => {
    expect(board([vacant()])).toContain(`class="${buttonClasses("primary", "md")} flex-1 basis-36">Add tenant</button>`);
  });

  it("keeps a card that never had a tenant as it was, with the Vacant pill: no link, since there are no past tenants", () => {
    const out = board([card({ status: "needs-tenant", next: null })]);
    expect(out).toContain("No tenant recorded yet.");
    expect(out).toContain(`<span class="${pillClasses("neutral")}">Vacant</span>`);
    expect(out).not.toContain("Past tenants");
    expect(out).not.toContain("/tenants/");
    expect(out).toContain(">Add tenant</button>");
  });

  it("says only that the card is vacant when it does not know since when", () => {
    const out = board([vacant({ vacancy: undefined })]);
    expect(out).toContain(`<span class="${pillClasses("neutral")}">Vacant</span>`);
    expect(out).toContain("No tenant recorded yet.");
  });

  it("gives every button and link of a board with a vacant card room for a thumb and feedback on a press", () => {
    const out = board([vacant(), card(), card({ status: "needs-tenant", next: null, portionId: "p3" })]);
    expect(smallTargets(out)).toEqual([]);
    expect(unpressedTargets(out)).toEqual([]);
  });
});

describe("PortionBoard: rent against the amount received", () => {
  const paid = (amount: number, rentReference: number | null, rentDifference: number | null) =>
    card({
      status: "paid",
      entry: { tenant: "Asha", count: 4, amount },
      next: null,
      rentReference,
      rentDifference,
    });

  it("says how much more than the rent a paid card received, among the facts, next to what was received", () => {
    const out = board([paid(10030, 10000, 30)]);
    expect(out).toContain('<dt class="text-muted">Received</dt><dd class="font-display font-semibold tabular-nums">₹\u00a010,030</dd>');
    expect(out).toContain('<dt class="text-muted">Compared with rent</dt><dd class="font-medium">₹\u00a030 more than rent (₹\u00a010,000)</dd>');
  });

  it("says how much less, with no minus sign", () => {
    const out = board([paid(9999, 10000, -1)]);
    expect(out).toContain("₹ 1 less than rent (₹ 10,000)");
    expect(out).not.toMatch(/₹\s*[-−]/);
  });

  it("says nothing extra when the rent was paid exactly", () => {
    const out = board([paid(10000, 10000, 0)]);
    expect(out).not.toContain("than rent");
  });

  it("says nothing when there is no earlier entry to compare with", () => {
    const out = board([paid(7000, null, null)]);
    expect(out).toContain("₹ 7,000");
    expect(out).not.toContain("than rent");
  });

  it("says nothing on a pending card, even though it has a reference rent", () => {
    const out = board([card({ rentReference: 10000, rentDifference: null })]);
    expect(out).not.toContain("than rent");
  });

  it("keeps the Edit amount and Undo buttons on a paid card with a difference", () => {
    const out = board([paid(10030, 10000, 30)]);
    expect(out).toContain("Edit amount");
    expect(out).toContain(">Undo<");
  });
});

describe("ExitGuard", () => {
  const out = html(createElement(ExitGuard));

  it("renders an always-present, empty live region, so a normal visit shows nothing", () => {
    expect(out).toMatch(/^<div role="status" class="[^"]*"><\/div>$/);
    expect(out).not.toContain("<p");
    expect(out).not.toContain("Press back again to exit");
  });

  it("has the payment toast's look, and does not catch taps itself", () => {
    expect(out).toContain("pointer-events-none fixed inset-x-4");
    expect(out).toContain("z-50 mx-auto max-w-md");
  });

  it("sits higher than the shared toast, so the two stack instead of covering each other", () => {
    expect(out).toContain("bottom-toast-high");
    expect(out).not.toContain("bottom-20");
    // the shared region, in the root layout, is at bottom-toast; the board no longer has a region of its own
    expect(html(createElement(ToastProvider))).toMatch(/class="[^"]*\bbottom-toast\b(?!-)/);
    expect(board([card()])).not.toContain("fixed inset-x-4");
  });
});

describe("PaymentSheet", () => {
  const props = {
    monthKey: "2026-10",
    monthLabel: "October 2026",
   
    cards: [card({ status: "needs-tenant", next: null })],
    initialPortionId: "p1",
    defaultDate: "2026-10-05",
    onClose: () => {},
  };

  it("has a collapsed Tenancy details section in the New tenant sheet, with the move-in date set to the default", () => {
    const out = html(createElement(PaymentSheet, { ...props, mode: "new-tenant" }));
    expect(out).toContain("Tenancy details (optional)");
    expect(out).toMatch(/<details(?![^>]*\bopen\b)[^>]*>/);
    for (const label of ["Move-in date", "Advance (₹)", "Advance date", "Agreement end", "Phone"]) {
      expect(out).toContain(label);
    }
    // the move-in date field starts on today; the Date received field does too
    expect(out.match(/value="2026-10-05"/g)).toHaveLength(2);
  });

  it("draws the section as a box with a visible border and a chevron that turns when it is open", () => {
    const out = html(createElement(PaymentSheet, { ...props, mode: "new-tenant" }));
    // a native disclosure: details and summary, still at least 44px tall
    expect(out).toMatch(/<details[^>]*class="[^"]*\bgroup\b[^"]*border-control[^"]*"/);
    expect(out).not.toMatch(/<details[^>]*border-line/);
    const summary = out.match(/<summary[^>]*>[\s\S]*?<\/summary>/)?.[0] ?? "";
    expect(summary).toContain("min-h-11");
    expect(summary).toContain("Tenancy details (optional)");
    // the chevron is drawn, hidden from screen readers, and rotates with the details element
    expect(summary).toMatch(/<svg[^>]*aria-hidden="true"/);
    expect(summary).toContain("group-open:rotate-90");
  });

  it("has its status region on the page from the start, empty, for the tenancy warning", () => {
    const out = html(createElement(PaymentSheet, { ...props, mode: "new-tenant" }));
    expect(out).toContain('<div role="status"></div>');
    expect(out).not.toContain("weren&#x27;t saved");
  });

  it("marks the portions with no tenant as vacant in the choice of portion, and no other", () => {
    const cards = [
      card({ portionId: "p1", name: "Ground floor" }),
      card({ portionId: "p2", name: "Shop", status: "vacant", next: null, vacancy: { since: "2026-10-20", previousTenant: "Asha" } }),
      card({ portionId: "p3", name: "Attic", status: "needs-tenant", next: null }),
      card({ portionId: "p4", name: "Hall", status: "paid", entry: { tenant: "Dev", count: 2, amount: 4000 }, next: null }),
    ];
    const out = html(createElement(PaymentSheet, { ...props, cards, mode: "new-tenant", initialPortionId: null }));
    expect(out).toContain('<option value="p1">Ground floor</option>');
    expect(out).toContain('<option value="p2">Shop (vacant)</option>');
    expect(out).toContain('<option value="p3">Attic (vacant)</option>');
    expect(out).toContain('<option value="p4">Hall</option>');
  });

  it("does not offer the section when logging or editing a payment", () => {
    for (const mode of ["log", "edit"] as const) {
      const out = html(
        createElement(PaymentSheet, { ...props, mode, cards: [card({ status: "pending" })] }),
      );
      expect(out).not.toContain("Tenancy details");
    }
  });
});

describe("TenancyForm", () => {
  it("renders the Add details form open, with every field labelled and a Save button", () => {
    const out = html(
      createElement(TenancyForm, {
        target: { mode: "create", portionId: "p1", tenant: "Asha" },
        initial: emptyTenancyForm("2026-10-05"),
      }),
    );
    for (const label of ["Phone", "Move-in date", "Agreement end", "Advance (₹)", "Advance date", "Notes"]) {
      expect(out).toMatch(new RegExp(`<label[^>]*>\\s*<span[^>]*>${label.replace(/[()]/g, "\\$&")}</span>\\s*<(input|textarea)`));
    }
    expect(out).toContain('value="2026-10-05"');
    expect(out).toContain("Save details");
    expect(out).toContain('maxLength="500"');
    // the status region is on the page from the start, empty, so its text is announced when it appears
    expect(out).toContain('<div role="status"></div>');
    expect(out).not.toContain('<p role="alert"');
    // a conflict is shown by the page itself, not by the form
    expect(out).not.toContain('role="alert"');
    expect(out).not.toContain(">Cancel<");
  });

  it("hints under the move-in date of the Add details form that it can be changed, and links the hint to the field", () => {
    const out = html(
      createElement(TenancyForm, {
        target: { mode: "create", portionId: "p1", tenant: "Asha" },
        initial: emptyTenancyForm("2026-10-05"),
      }),
    );
    expect(out).toContain("Change this if the tenant moved in earlier.");
    const hintId = out.match(/<p id="([^"]+)"[^>]*>Change this if the tenant moved in earlier\./)?.[1];
    expect(hintId).toBeTruthy();
    expect(out).toContain(`aria-describedby="${hintId}"`);
  });

  it("renders the edit form closed, behind an Edit button", () => {
    const out = html(
      createElement(TenancyForm, {
        target: { mode: "edit", portionId: "p1", tenant: "Asha", id: "t-1", expectedUpdatedAt: "x" },
        initial: emptyTenancyForm("2026-01-15"),
      }),
    );
    expect(out).toContain(">Edit<");
    expect(out).toContain('<div role="status"></div>');
    expect(out).not.toContain('role="alert"');
    expect(out).not.toContain("<form");
  });
});

describe("MoveOutForm", () => {
  it("renders a Move out button that names the tenant, and no form until it is pressed", () => {
    const out = html(
      createElement(MoveOutForm, {
        portionName: "Ground floor",
        tenant: "Asha",
        portionId: "p1",
        target: { id: "t-1", expectedUpdatedAt: "x", hasAdvance: true, initialNotes: "" },
        initial: emptyMoveOutForm("2026-10-05", { advanceStatus: "Held", notes: "" }),
      }),
    );
    expect(out).toContain('aria-label="Move out Asha"');
    expect(out).toContain(">Move out<");
    // a conflict is shown by the page itself, not by the form
    expect(out).not.toContain('role="alert"');
    expect(out).not.toContain("<form");
  });
});

describe("the tenant details loading screen", () => {
  const out = html(createElement(TenantsLoading));

  it("has a working back link that carries the month in the address, and says what is loading", () => {
    expect(out).toContain('href="/"');
    nav.search = "month=2026-10";
    expect(html(createElement(TenantsLoading))).toContain('href="/?month=2026-10"');
    nav.search = "";
    expect(out).toContain('aria-label="Back to month"');
    expect(out).toContain("Loading tenant details");
    expect(out).toContain('aria-busy="true"');
  });

  it("shows a title bar and two cards, with the existing colour tokens", () => {
    expect(out.match(/rounded-card border border-line bg-surface/g)).toHaveLength(2);
    expect(out).toContain("bg-line");
  });

  it("pulses only for people who have not asked for less motion", () => {
    expect(out).toContain("animate-pulse");
    expect(out).toContain("motion-reduce:animate-none");
    // every animated bar has the fallback
    expect(out.match(/animate-pulse/g)!.length).toBe(out.match(/motion-reduce:animate-none/g)!.length);
  });
});

describe("a portion that is switched off", () => {
  const paidOff = () =>
    card({ status: "paid", entry: { tenant: "Dev", count: 2, amount: 7000 }, next: null, rentReference: 7000, rentDifference: 0, inactive: true });

  it("says so on its card, among its notes, and still offers Edit amount and Undo", () => {
    const out = board([paidOff()]);
    expect(out).toContain("Switched off in Portion settings.");
    expect(out).toContain("Edit amount");
    expect(out).toContain("Undo");
    expect(out).toMatch(/<p class="[^"]*">Switched off in Portion settings\.<\/p>/);
  });

  it("keeps Log payment on its card while the rent is owed (a pending card), with the same line", () => {
    const out = board([card({ inactive: true })]);
    expect(out).toContain("Switched off in Portion settings.");
    expect(out).toContain("Log payment");
    expect(out).toContain("Pending");
  });

  it("says nothing about it on a card that is on", () => {
    expect(board([card({ status: "paid", entry: { tenant: "Dev", count: 2, amount: 7000 }, next: null })])).not.toContain("Switched off");
  });

  it("does not offer Add details on its card, which the tenant page would refuse, but a link to the tenant page, where a move-out is recorded", () => {
    for (const off of [paidOff(), card({ inactive: true })]) {
      const out = board([off]);
      expect(out).not.toContain("Add details");
      expect(out).toContain('aria-label="Tenant page for Ground floor"');
      expect(out).toMatch(/<a [^>]*href="\/tenants\/p1\?month=2026-10"[^>]*>Tenant page<\/a>/);
    }
  });

  it("keeps the Details link and the chips on its card when its tenant has details", () => {
    const out = board([card({ inactive: true, tenancy: SUMMARY })]);
    expect(out).toContain('aria-label="Details for Ground floor"');
    expect(out).toContain("Agreement ends 15 Mar 2027");
    expect(out).not.toContain("Add details");
    expect(out).not.toContain("Tenant page");
  });

  it("still offers Add details on a card that is on, and no Tenant page link", () => {
    const out = board([card()]);
    expect(out).toContain('aria-label="Add details for Ground floor"');
    expect(out).not.toContain("Tenant page");
  });

  it("keeps every target of a board with a switched-off card large enough and pressable", () => {
    const out = board([paidOff(), card({ portionId: "p2", name: "First floor" })]);
    expect(smallTargets(out)).toEqual([]);
    expect(unpressedTargets(out)).toEqual([]);
  });

  it("is never offered in the New tenant list, though its card is on the screen", () => {
    const out = html(
      createElement(
        ToastProvider,
        null,
        createElement(PaymentSheet, {
          mode: "new-tenant",
          monthKey: "2026-10",
          monthLabel: "October 2026",
         
          cards: [card({ portionId: "p1", name: "Ground floor" }), card({ ...paidOff(), portionId: "p2", name: "Back room" })],
          initialPortionId: null,
          defaultDate: "2026-10-05",
          onClose: () => {},
        }),
      ),
    );
    expect(out).toContain("Ground floor");
    expect(out).not.toContain("Back room");
  });
});
