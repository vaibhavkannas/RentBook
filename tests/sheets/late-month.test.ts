import { describe, expect, it } from "vitest";
import { deriveMonthView, LATER_ENTRY_LOG_REASON } from "@/lib/domain/month-view";
import { nextCount } from "@/lib/domain/rent-rules";
import { sameTenantName } from "@/lib/domain/tenancy";
import { loadSnapshot, logPayment, undoPayment, type LogPaymentInput } from "@/lib/sheets/service";
import { LOG_TAB } from "@/lib/sheets/settings-store";
import { FakeGateway } from "../support/fake-gateway";
import { SCHEDULE_HEADERS, scheduleRow, settingsGridWithActive, TOTAL_HEADER, type Entry } from "../support/fixtures";

// A payment's number is the number of the payment before it, plus 1. So a month that was skipped cannot take its number once the
// same tenant has paid for a later month: the later payment already has it. Logging it is refused, whatever the request says.

const OPTIONS = { now: new Date("2026-12-02T10:00:00Z"), loggedBy: "owner@example.com", retryDelayMs: 0 };
const CYCLE = 7;

/** p1 has a cycle of 7 and a 5% hike. The second portion paid every month from September to December, so each month has its row. */
function setup(first: Entry, { delayMs = 0, active = {} as Record<string, unknown> } = {}) {
  const settings = settingsGridWithActive(active);
  settings[1][5] = CYCLE;
  settings[1][6] = 5;
  const rows = ["Sep-26", "Oct-26", "Nov-26", "Dec-26"].map((month, i) =>
    scheduleRow(month, [i === 0 ? first : null, ["Bala", i + 1, 9000], null, null, null], i + 2),
  );
  const gateway = new FakeGateway({ Schedule: [SCHEDULE_HEADERS, ...rows], Settings: settings }, { delayMs });
  return { gateway, scheduleTab: "Schedule", totalHeader: TOTAL_HEADER as string | null };
}
type Ctx = ReturnType<typeof setup>;

const ASHA_5: Entry = ["Asha", 5, 12700];
const log = (ctx: Ctx, month: number, extra: Partial<LogPaymentInput> = {}) =>
  logPayment(ctx, { month: { year: 2026, month }, portionId: "p1", amount: 12700, dateReceived: "2026-12-02", ...extra }, OPTIONS);
const cardOf = async (ctx: Ctx, month: number) => {
  const { rows, portions, tenancies } = await loadSnapshot(ctx);
  return deriveMonthView(rows, portions, { year: 2026, month }, tenancies).cards.find((c) => c.portionId === "p1")!;
};
const undo = async (ctx: Ctx, month: number) =>
  undoPayment(ctx, { month: { year: 2026, month }, portionId: "p1", expected: (await cardOf(ctx, month)).entry! }, OPTIONS);
const snapshot = (ctx: Ctx) => JSON.stringify([...ctx.gateway.tabs]);

async function expectRefused(ctx: Ctx, month: number, extra: Partial<LogPaymentInput> = {}) {
  const before = snapshot(ctx);
  await expect(log(ctx, month, extra)).rejects.toMatchObject({ code: "conflict", message: LATER_ENTRY_LOG_REASON, details: undefined });
  expect(snapshot(ctx), "nothing was written").toBe(before);
}

describe("a skipped month logged after a later one of the same tenant", () => {
  it("is refused with what to do, and nothing is written to the Schedule or the Payments Log", async () => {
    const ctx = setup(ASHA_5);
    expect((await log(ctx, 11)).entry.count).toBe(6);
    await expectRefused(ctx, 10);
    expect(ctx.gateway.tabs.get(LOG_TAB)).toHaveLength(2);
    expect((await cardOf(ctx, 10)).logBlockedReason).toBe(LATER_ENTRY_LOG_REASON);
  });

  it("gives the right numbers, and the hike, when the owner does what the message says", async () => {
    const ctx = setup(ASHA_5);
    await log(ctx, 11);
    await undo(ctx, 11);
    expect((await log(ctx, 10)).entry.count).toBe(6);
    expect((await log(ctx, 11)).entry.count).toBe(7);
    expect((await cardOf(ctx, 12)).next).toMatchObject({ count: 1, suggestedAmount: 13335, startsNewCycle: true });
  });

  it("cannot be got round by a Replace of nothing, or by naming the same tenant as a new one", async () => {
    const ctx = setup(ASHA_5);
    await log(ctx, 11);
    await expectRefused(ctx, 10, { overwrite: true });
    await expectRefused(ctx, 10, { newTenantName: " asha " });
    await expectRefused(ctx, 10, { newTenantName: "Asha", overwrite: true });
  });

  it("is refused before a tenant's very first entry too: it would be a second payment 1", async () => {
    const ctx = setup(null);
    await log(ctx, 11, { newTenantName: "Asha" });
    await expectRefused(ctx, 10, { newTenantName: "Asha" });
  });
});

describe("a Replace that would start the numbers again in front of the same tenant's later payment", () => {
  const seen = (count: number, tenant = "Asha") => ({ overwrite: true, expected: { tenant, count, amount: 12700 } });

  it("is refused: the later payment would no longer follow the number before it", async () => {
    const ctx = setup(ASHA_5);
    await log(ctx, 10);
    await log(ctx, 11);
    await expectRefused(ctx, 10, { newTenantName: "asha", ...seen(6) });
  });

  it("is refused when the later payment is the new tenant's own payment 1", async () => {
    const ctx = setup(ASHA_5);
    await log(ctx, 10);
    await log(ctx, 11, { newTenantName: "Zara" });
    await expectRefused(ctx, 10, { newTenantName: "Zara", ...seen(6) });
  });

  it("is taken when the number stays as it is, and when the later payment is someone else's", async () => {
    const ctx = setup(null);
    await log(ctx, 10, { newTenantName: "Asha" });
    await log(ctx, 11);
    expect((await log(ctx, 10, { newTenantName: "Asha", amount: 12000, ...seen(1) })).entry).toEqual({ tenant: "Asha", count: 1, amount: 12000 });
    expect((await log(ctx, 11, { newTenantName: "Zara", ...seen(2) })).entry).toMatchObject({ tenant: "Zara", count: 1 });
    expect((await log(ctx, 10, { newTenantName: "Dev", overwrite: true })).entry).toMatchObject({ tenant: "Dev", count: 1 });
  });
});

describe("what is still taken", () => {
  it("a first-ever entry, and a month with nothing after it", async () => {
    const ctx = setup(null);
    expect((await log(ctx, 10, { newTenantName: "Asha" })).entry.count).toBe(1);
    expect((await log(ctx, 12)).entry.count).toBe(2);
  });

  it("the old tenant's skipped month, when the next entry is someone else's", async () => {
    const ctx = setup(ASHA_5);
    await log(ctx, 11, { newTenantName: "Zara" });
    expect((await log(ctx, 10)).entry).toMatchObject({ tenant: "Asha", count: 6 });
    expect((await cardOf(ctx, 12)).next).toMatchObject({ tenant: "Zara", count: 2 });
  });

  it("a different new tenant in the skipped month", async () => {
    const ctx = setup(ASHA_5);
    await log(ctx, 11);
    expect((await log(ctx, 10, { newTenantName: "Zara" })).entry).toMatchObject({ tenant: "Zara", count: 1 });
  });

  it("a Replace and an edit of a month that has later entries: the number stays", async () => {
    const ctx = setup(ASHA_5);
    await log(ctx, 10);
    await log(ctx, 11);
    expect((await log(ctx, 10, { overwrite: true, amount: 12000 })).entry).toMatchObject({ count: 6, amount: 12000 });
    const expected = { tenant: "Asha", count: 6, amount: 12000 };
    expect((await log(ctx, 10, { overwrite: true, amount: 12500, expected })).entry).toMatchObject({ count: 6, amount: 12500 });
  });

  it("the rent of a switched-off portion that is still let, with the same rule for its skipped months", async () => {
    const ctx = setup(ASHA_5, { active: { p1: "No" } });
    expect((await log(ctx, 11)).entry.count).toBe(6);
    await expectRefused(ctx, 10);
    expect((await log(ctx, 12)).entry.count).toBe(7);
  });

  it("the other refusals come first: a month that has a payment is still a duplicate, with the entry a Replace needs", async () => {
    const ctx = setup(ASHA_5);
    await log(ctx, 10);
    await log(ctx, 11);
    await expect(log(ctx, 10)).rejects.toMatchObject({ code: "conflict", details: { existingAmount: 12700, existingTenant: "Asha", existingCount: 6 } });
  });
});

describe("a month in front of a tenant whose numbers were typed part-way through a cycle", () => {
  const ADD_ASHA = { newTenantName: "Asha" };
  /** The portion's cells for Sep, Oct and Nov, as typed in the Sheet by hand. */
  function typed(sep: Entry, oct: Entry, nov: Entry) {
    const ctx = setup(sep);
    const grid = ctx.gateway.tabs.get("Schedule")!;
    [oct, nov].forEach((entry, i) => {
      grid[i + 2] = scheduleRow(["Oct-26", "Nov-26"][i], [entry, ["Bala", i + 2, 9000], null, null, null], i + 3);
    });
    return ctx;
  }
  const numbers = async (ctx: Ctx) => {
    const { rows } = await loadSnapshot(ctx);
    return rows.map((row) => row.entries.get("p1")?.count ?? null);
  };

  it("is logged as payment 1 when the portion has no earlier entry, and the typed numbers and the hike stay", async () => {
    const ctx = typed(null, ["Asha", 5, 12700], ["Asha", 6, 12700]);
    expect((await log(ctx, 9, ADD_ASHA)).entry).toEqual({ tenant: "Asha", count: 1, amount: 12700 });
    expect(await numbers(ctx)).toEqual([1, 5, 6, null]);
    expect((await log(ctx, 12)).entry.count).toBe(7);
  });

  it("is logged when the entry before it, or the one it replaces, is someone else's", async () => {
    const after = typed(["Zara", 3, 9000], null, ["Asha", 5, 12700]);
    expect((await log(after, 10, ADD_ASHA)).entry.count).toBe(1);
    expect(await numbers(after)).toEqual([3, 1, 5, null]);
    const replaced = typed(["Zara", 3, 9000], ["Asha", 5, 12700], null);
    const expected = { tenant: "Zara", count: 3, amount: 9000 };
    expect((await log(replaced, 9, { ...ADD_ASHA, overwrite: true, expected })).entry.count).toBe(1);
    expect(await numbers(replaced)).toEqual([1, 5, null, null]);
  });

  it("is still refused when the later payment is number 1, or the tenant has an earlier entry too", async () => {
    const cases: Array<[Ctx, number]> = [
      [typed(null, ["Asha", 1, 12700], ["Asha", 2, 12700]), 9],
      [typed(["Asha", 4, 12700], null, ["Asha", 5, 12700]), 10],
      [typed(["Asha", 4, 12700], ["Zara", 1, 9000], ["Asha", 5, 12700]), 10],
    ];
    for (const [ctx, month] of cases) {
      // The first write of all adds the app's own tabs; this one is for another portion.
      await log(ctx, 12, { portionId: "p2", overwrite: true });
      await expectRefused(ctx, month, { ...ADD_ASHA, overwrite: true });
    }
  });
});

describe("the numbers in the Schedule never repeat or go back", () => {
  /** Each entry that follows one of the same tenant has the number after it (or 1, where the test starts that tenant again by name). */
  async function expectNumbersInOrder(ctx: Ctx, restarts = false) {
    const { rows } = await loadSnapshot(ctx);
    const entries = rows.map((row) => row.entries.get("p1")).filter((e) => e != null);
    for (let i = 1; i < entries.length; i++) {
      if (sameTenantName(entries[i].tenant, entries[i - 1].tenant)) {
        if (restarts && entries[i].count === 1) continue;
        expect(entries[i].count, JSON.stringify(entries)).toBe(nextCount(entries[i - 1].count, CYCLE));
      }
    }
  }

  it.each([
    ["the earlier month first", [10, 11], [6, 7]],
    ["the later month first", [11, 10], [6, null]],
  ] as const)("when two months are logged at once, %s", async (_what, months, counts) => {
    const ctx = setup(ASHA_5, { delayMs: 1 });
    const results = await Promise.allSettled(months.map((month) => log(ctx, month)));
    expect(results.map((r) => (r.status === "fulfilled" ? r.value.entry.count : null))).toEqual(counts);
    for (const r of results) if (r.status === "rejected") expect(r.reason).toMatchObject({ code: "conflict", message: LATER_ENTRY_LOG_REASON });
    await expectNumbersInOrder(ctx);
  });

  it.each([
    ["", false],
    [", with the same tenant started again by name", true],
  ])("after any mix of logs, new tenants, replaces and undos, one at a time or all at once%s", async (_what, restarts) => {
    let seed = 7;
    const random = (below: number) => (seed = (seed * 48271) % 2147483647) % below;
    let refused = 0;
    for (let run = 0; run < 60; run++) {
      const ctx = setup(["Asha", 1 + random(CYCLE), 12700]);
      for (let step = 0; step < 8; step++) {
        const actions = Array.from({ length: 1 + random(3) }, (_, i) => {
          const month = 10 + random(3);
          const kind = random(restarts ? 7 : 6);
          if (kind === 0) return undo(ctx, month);
          if (kind === 1) return log(ctx, month, { newTenantName: `Tenant ${run} ${step} ${i}` });
          if (kind === 6) return log(ctx, month, { newTenantName: "Asha", overwrite: true });
          return log(ctx, month, { overwrite: kind === 2 });
        });
        for (const result of await Promise.allSettled(actions)) {
          if (result.status === "rejected" && result.reason.message === LATER_ENTRY_LOG_REASON) refused++;
        }
        await expectNumbersInOrder(ctx, restarts);
      }
    }
    expect(refused).toBeGreaterThan(20);
  });
});

describe("a skipped month between numbers typed by hand that already fit", () => {
  /** September is Asha 1, November was typed by hand with `later`, and October is blank. */
  function gap(later: [string, number, number]) {
    const ctx = setup(["Asha", 1, 12700]);
    ctx.gateway.tabs.get("Schedule")![3].splice(1, 3, ...later);
    return ctx;
  }

  it("is logged when the number it gets is below the later one of the same tenant", async () => {
    const ctx = gap(["Asha", 3, 12700]);
    expect((await cardOf(ctx, 10)).logBlockedReason).toBeUndefined();
    expect((await log(ctx, 10)).entry).toMatchObject({ tenant: "Asha", count: 2 });
    expect((await cardOf(ctx, 11)).entry).toMatchObject({ count: 3 });
  });

  it("is logged for each month of a longer gap while the numbers stay below the later one", async () => {
    const ctx = setup(["Asha", 1, 12700]);
    ctx.gateway.tabs.get("Schedule")![4].splice(1, 3, "Asha", 4, 12700);
    expect((await log(ctx, 10)).entry.count).toBe(2);
    expect((await log(ctx, 11)).entry.count).toBe(3);
  });

  it.each([
    ["equal to", 2],
    ["below", 1],
  ])("is still refused when the later number is %s the one it would get", async (_what, laterCount) => {
    const ctx = gap(["Asha", laterCount, 12700]);
    await cardOf(ctx, 10); // reading creates the tabs that are missing
    await expectRefused(ctx, 10);
    expect((await cardOf(ctx, 10)).logBlockedReason).toBe(LATER_ENTRY_LOG_REASON);
  });

  it("is still refused for a New tenant of the same name, which starts at 1 in front of the later number", async () => {
    const ctx = gap(["Asha", 3, 12700]);
    await cardOf(ctx, 10);
    await expectRefused(ctx, 10, { newTenantName: "Asha" });
  });

  it("is still refused when the number it would get starts a new cycle", async () => {
    const ctx = setup(["Asha", CYCLE, 12700]);
    ctx.gateway.tabs.get("Schedule")![3].splice(1, 3, "Asha", 3, 12700);
    await cardOf(ctx, 10); // reading creates the tabs that are missing
    await expectRefused(ctx, 10);
  });
});
