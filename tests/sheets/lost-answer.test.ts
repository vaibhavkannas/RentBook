import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { configError, rateLimited, unavailable } from "@/lib/errors";
import type { CellWrite, ValueRender } from "@/lib/sheets/gateway";
import { getMonthView, logPayment, LOST_WRITE_READ_LIMIT_MS, undoPayment, type LogPaymentInput, type SheetsContext } from "@/lib/sheets/service";
import { LOG_TAB } from "@/lib/sheets/settings-store";
import { cell, FakeGateway } from "../support/fake-gateway";
import { baseSchedule, TOTAL_HEADER } from "../support/fixtures";

// Google can do a write and its answer can still be lost (the gateway gives up after 10 seconds). The Sheet then holds the payment,
// so an answer of "not saved" is wrong: the cells are read again, and what they hold decides what the person is told.

const OCT = { year: 2026, month: 10 };
const SEP = { year: 2026, month: 9 };
const OPTIONS = { now: new Date("2026-10-05T04:30:00Z"), retryDelayMs: 0, loggedBy: "owner@example.com" };
const RELOAD = "Tap another tab at the bottom of the screen and come back, then check before trying again.";
const UNCONFIRMED_SAVE = `Google didn't confirm the save, so it may or may not be in your Sheet. ${RELOAD}`;
const UNCONFIRMED_UNDO = `Google didn't confirm the undo, so the payment may or may not still be in your Sheet. ${RELOAD}`;

/** What becomes of the next write to the Schedule, and of the reads after it. */
class LossyGateway extends FakeGateway {
  /** The write lands, or not, and then this is thrown. Null: nothing goes wrong. */
  write: { lands: boolean; error: unknown } | null = null;
  /** What the first read after the lost write does. */
  readBack: "works" | "fails" | "hangs" = "works";
  /** Someone else's change to the Sheet, right after the lost write. */
  meanwhile: (() => void) | null = null;
  private lost = false;

  async updateValues(writes: CellWrite[]) {
    const plan = this.write;
    if (plan === null || !writes.some((write) => write.tab === "Schedule")) return super.updateValues(writes);
    this.write = null;
    this.lost = true;
    if (plan.lands) await super.updateValues(writes);
    else this.calls.push("updateValues");
    this.meanwhile?.();
    throw plan.error;
  }

  async getValues(tab: string, a1: string, render: ValueRender) {
    const first = this.lost;
    this.lost = false;
    if (first && this.readBack === "fails") throw unavailable();
    if (first && this.readBack === "hangs") return new Promise<never>(() => undefined);
    return super.getValues(tab, a1, render);
  }
}

async function ready(schedule: unknown[][] = baseSchedule()) {
  const fake = new LossyGateway({ Schedule: schedule });
  const ctx: SheetsContext = { gateway: fake, scheduleTab: "Schedule", totalHeader: TOTAL_HEADER };
  await getMonthView(ctx, OCT);
  return { fake, ctx };
}

const pay = (ctx: SheetsContext, extra: Partial<LogPaymentInput> = {}) =>
  logPayment(ctx, { month: OCT, portionId: "p1", amount: 5450, dateReceived: "2026-10-05", ...extra }, OPTIONS);

/** p1's September payment as the fixture has it. */
async function september(ctx: SheetsContext) {
  return (await getMonthView(ctx, SEP)).cards.find((c) => c.portionId === "p1")!.entry!;
}

/** The three ways the app changes a payment. */
const WRITES = [
  { name: "a payment", action: "Logged", message: UNCONFIRMED_SAVE, amount: 5450, month: OCT, run: (ctx: SheetsContext) => pay(ctx) },
  {
    name: "an edit",
    action: "Edited",
    message: UNCONFIRMED_SAVE,
    amount: 5000,
    month: SEP,
    run: async (ctx: SheetsContext) => pay(ctx, { month: SEP, amount: 5000, overwrite: true, expected: await september(ctx) }),
  },
  {
    name: "an undo",
    action: "Undone",
    message: UNCONFIRMED_UNDO,
    amount: undefined,
    month: SEP,
    run: async (ctx: SheetsContext) => undoPayment(ctx, { month: SEP, portionId: "p1", expected: await september(ctx) }, OPTIONS),
  },
] as const;

const logRows = (fake: FakeGateway) => (fake.tabs.get(LOG_TAB) ?? []).slice(1);
const amountIn = async (ctx: SheetsContext, month: typeof OCT) =>
  (await getMonthView(ctx, month)).cards.find((c) => c.portionId === "p1")?.entry?.amount;

beforeEach(() => {
  for (const level of ["warn", "error", "info"] as const) vi.spyOn(console, level).mockImplementation(() => undefined);
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe.each(WRITES)("$name whose answer from Google is lost", ({ action, message, amount, month, run }) => {
  it.each([
    ["Google did not answer", () => unavailable()],
    ["an error nobody knows", () => new Error("socket hang up")],
    ["a later try was refused for too many requests", () => rateLimited()],
  ])("is a normal success when it is in the Sheet, with its Payments Log row (%s)", async (_what, error) => {
    const { fake, ctx } = await ready();
    fake.write = { lands: true, error: error() };
    await expect(run(ctx)).resolves.toMatchObject({ logWritten: true });
    expect(await amountIn(ctx, month)).toBe(amount);
    expect(logRows(fake)).toHaveLength(1);
    expect(logRows(fake)[0][8]).toBe(action);
  });

  it("is the error it was when it is not in the Sheet, and leaves no log row; trying again then works once", async () => {
    const { fake, ctx } = await ready();
    const before = JSON.stringify(await getMonthView(ctx, month));
    const error = unavailable();
    fake.write = { lands: false, error };
    await expect(run(ctx)).rejects.toBe(error);
    expect(JSON.stringify(await getMonthView(ctx, month))).toBe(before);
    expect(logRows(fake)).toEqual([]);
    await expect(run(ctx)).resolves.toMatchObject({ logWritten: true });
    expect(logRows(fake)).toHaveLength(1);
  });

  it.each([true, false])("is 'unconfirmed', never 'not saved', when the Sheet cannot be read either (landed: %s)", async (lands) => {
    const { fake, ctx } = await ready();
    fake.write = { lands, error: unavailable() };
    fake.readBack = "fails";
    await expect(run(ctx)).rejects.toMatchObject({ code: "unconfirmed", message });
    expect(logRows(fake)).toEqual([]);
  });

  it("is 'unconfirmed' when the cells hold neither what was there nor what was written", async () => {
    const { fake, ctx } = await ready();
    fake.meanwhile = () => {
      for (const row of fake.tabs.get("Schedule")!.slice(1)) row[3] = 777;
    };
    fake.write = { lands: true, error: unavailable() };
    await expect(run(ctx)).rejects.toMatchObject({ code: "unconfirmed", message });
    expect(logRows(fake)).toEqual([]);
  });

  it("does not wait longer for the read than the request has left", async () => {
    const { fake, ctx } = await ready();
    vi.useFakeTimers();
    fake.write = { lands: true, error: unavailable() };
    fake.readBack = "hangs";
    let outcome: unknown = null;
    const done = run(ctx).catch((error: unknown) => (outcome = error));
    await vi.advanceTimersByTimeAsync(LOST_WRITE_READ_LIMIT_MS - 1);
    expect(outcome).toBeNull();
    await vi.advanceTimersByTimeAsync(1);
    await done;
    expect(outcome).toMatchObject({ code: "unconfirmed", message });
  });

  it("does not ask the Sheet after a refusal that means nothing was done", async () => {
    const { fake, ctx } = await ready();
    const error = configError("Google rejected the service account key.");
    fake.write = { lands: false, error };
    await expect(run(ctx)).rejects.toBe(error);
    expect(fake.calls.at(-1)).toBe("updateValues");
  });

  it("is still 'too many requests' when the Sheet cannot be asked after that refusal", async () => {
    const { fake, ctx } = await ready();
    fake.write = { lands: false, error: rateLimited() };
    fake.readBack = "fails";
    await expect(run(ctx)).rejects.toMatchObject({ code: "rate-limited" });
  });
});

describe("the rest of a payment whose answer was lost", () => {
  it("still gets a retry for a Payments Log row that did not save", async () => {
    const { fake, ctx } = await ready();
    fake.write = { lands: true, error: unavailable() };
    fake.failOn.add("appendRow");
    await expect(pay(ctx)).resolves.toMatchObject({ logWritten: false, logRow: expect.arrayContaining(["Logged"]) });
    expect(cell(fake, "Schedule", "D", 6)).toBe(5450);
  });

  it("still saves a new tenant's details", async () => {
    const { fake, ctx } = await ready();
    fake.write = { lands: true, error: unavailable() };
    await expect(pay(ctx, { newTenantName: "Zara", tenancy: { moveIn: "2026-10-01" } })).resolves.toMatchObject({
      entry: { tenant: "Zara", count: 1 },
      tenancyWritten: true,
    });
  });

  it("knows an entry whose name was typed with spaces around it as the one that was there before", async () => {
    const { fake, ctx } = await ready();
    const row = fake.tabs.get("Schedule")!.find((r) => r[0] === "Sep-26")!;
    row[1] = ` ${row[1]} `;
    fake.write = { lands: false, error: unavailable() };
    await expect(WRITES[1].run(ctx)).rejects.toMatchObject({ code: "unavailable" });
  });

  it("keeps a typed total: landed, and not landed", async () => {
    const schedule = baseSchedule();
    (schedule[3] as unknown[])[16] = 27150;
    (schedule[4] as unknown[])[16] = 31350;
    for (const lands of [true, false]) {
      const { fake, ctx } = await ready(schedule);
      fake.write = { lands, error: unavailable() };
      const outcome = pay(ctx);
      if (lands) await expect(outcome).resolves.toMatchObject({ logWritten: true });
      else await expect(outcome).rejects.toMatchObject({ code: "unavailable" });
      expect(cell(fake, "Schedule", "Q", 6)).toBe(lands ? 5450 : undefined);
    }
  });

  it.each([
    [true, [4, 5]],
    [false, [null, 4]],
  ])("gives the next number to the payment waiting behind it, for another month (landed: %s)", async (lands, counts) => {
    const schedule = baseSchedule();
    const { fake, ctx } = await ready(schedule);
    await logPayment(ctx, { month: OCT, portionId: "p2", amount: 13300, dateReceived: "2026-10-05" }, OPTIONS);
    await logPayment(ctx, { month: { year: 2026, month: 11 }, portionId: "p2", amount: 13300, dateReceived: "2026-10-05" }, OPTIONS);
    fake.delayMs = 1;
    fake.write = { lands, error: unavailable() };
    const results = await Promise.allSettled([pay(ctx), pay(ctx, { month: { year: 2026, month: 11 } })]);
    const first = (await september(ctx)).count + 1;
    expect(results.map((r) => (r.status === "fulfilled" ? r.value.entry.count - first + 4 : null))).toEqual(counts);
  });

  it("puts no name, amount or cell text in the server log", async () => {
    const { fake, ctx } = await ready();
    fake.write = { lands: true, error: unavailable() };
    await pay(ctx, { amount: 5451 });
    const lines = [console.warn, console.error].flatMap((log) => vi.mocked(log).mock.calls.map(String));
    expect(lines.some((line) => line.includes("write-answer-lost"))).toBe(true);
    for (const line of lines) expect(line).not.toMatch(/Asha|5451/);
  });
});
