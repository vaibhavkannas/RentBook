import { describe, expect, it } from "vitest";
import { AppError } from "@/lib/errors";
import { duplicateMonths, parseSchedule } from "@/lib/sheets/schedule";
import { getMonthView, loadSnapshot, logPayment, undoPayment, type LogPaymentInput, type SheetsContext } from "@/lib/sheets/service";
import { SETTINGS_TAB } from "@/lib/sheets/settings-store";
import { checkSheet } from "@/lib/sheets/sheet-checks";
import { classifyUndo } from "@/lib/write-flow";
import { cell, FakeGateway } from "../support/fake-gateway";
import { baseSchedule, monthCell, PORTIONS, scheduleRow, settingsGrid, TOTAL_HEADER, type Entry } from "../support/fixtures";

// What the owner may leave in the Sheet when they type in it themselves: a month in the long style, a blank name, a month on two
// rows, an amount that is text. Each goes through the FakeGateway, so what is asserted is what the Sheet then holds.

type World = SheetsContext & { gateway: FakeGateway };

function world(schedule: unknown[][] = baseSchedule(), settings: unknown[][] = settingsGrid()): World {
  return { gateway: new FakeGateway({ Schedule: schedule, [SETTINGS_TAB]: settings }), scheduleTab: "Schedule", totalHeader: TOTAL_HEADER };
}

const by = { now: new Date("2026-10-02T10:00:00.000Z"), loggedBy: "owner@example.com", retryDelayMs: 0 };

describe("the style of a new month row after May", () => {
  const after = async (april: string) => {
    const schedule = baseSchedule();
    schedule[3][0] = april;
    schedule[4][0] = "May 2026";
    const ctx = world(schedule);
    for (const month of [6, 7]) {
      await logPayment(ctx, { month: { year: 2026, month }, portionId: "p1", amount: 5450, dateReceived: `2026-0${month}-02` }, by);
    }
    return [cell(ctx.gateway, "Schedule", "A", 6), cell(ctx.gateway, "Schedule", "A", 7)];
  };

  it("stays long when the row above May is long", async () => {
    expect(await after("April 2026")).toEqual(["June 2026", "July 2026"]);
  });

  it("stays short when the row above May is short", async () => {
    expect(await after("Apr 2026")).toEqual(["Jun 2026", "Jul 2026"]);
  });
});

describe("a portion with no name", () => {
  it.each([["an empty cell", ""], ["spaces", "  "], ["nothing", undefined], ["null", null]])("is called by its id when Name holds %s", async (_what, name) => {
    const settings = settingsGrid();
    settings[1][0] = " p1 ";
    settings[1][1] = name;
    expect((await loadSnapshot(world(baseSchedule(), settings))).portions[0]).toMatchObject({ id: "p1", name: "p1" });
  });

  it("keeps a name that is there exactly as it is typed, spaces and all (the Payments Log is matched by it)", async () => {
    const settings = settingsGrid();
    settings[1][1] = "Attic ";
    expect((await loadSnapshot(world(baseSchedule(), settings))).portions[0].name).toBe("Attic ");
  });
});

const SEP = { year: 2026, month: 9 };
const OCT = { year: 2026, month: 10 };
const ASHA = { tenant: "Asha", count: 3, amount: 5450 };
const setUp = async (ctx: World) => {
  await loadSnapshot(ctx);
  const { checks } = await checkSheet(ctx.gateway, { scheduleTab: "Schedule", totalHeader: TOTAL_HEADER });
  expect(checks).toHaveLength(11);
  return checks;
};
const monthsCheck = async (ctx: World) => (await setUp(ctx)).find((check) => check.id === "months")!;

/** The rows of September, 5 and 6: the second is blank, or holds an entry of p1 and nothing else. */
function twoSeptembers(second: Entry = null): unknown[][] {
  const schedule = baseSchedule();
  schedule.push(scheduleRow("Sep-26", [second, null, null, null, null], 6));
  return schedule;
}

describe("a month on two rows of the Schedule", () => {
  const REFUSED =
    "September 2026 is on more than one row of the Schedule tab (rows 5 and 6), so nothing was changed. Keep one row for September 2026 in your Sheet, then try again.";
  const log = (extra: Partial<LogPaymentInput>) => (ctx: World) =>
    logPayment(ctx, { month: SEP, portionId: "p1", amount: 5000, dateReceived: "2026-09-02", ...extra }, by);
  const WRITES: [string, (ctx: World) => Promise<unknown>][] = [
    ["an edit", log({ overwrite: true, expected: ASHA })],
    ["a plain log (with no Replace offered)", log({})],
    ["a log of a portion with no payment there", log({ portionId: "p4" })],
    ["a Replace", log({ overwrite: true })],
    ["a new tenant", log({ newTenantName: "Noor", overwrite: true })],
    ["an undo", (ctx) => undoPayment(ctx, { month: SEP, portionId: "p1", expected: ASHA }, by)],
  ];

  describe.each([
    ["the lower row blank", null],
    ["an entry on both rows", ["Asha", 3, 5000] as Entry],
  ])("with %s", (_rows, second) => {
    it.each(WRITES)("refuses %s with the rows to look at, and changes nothing", async (_what, write) => {
      const ctx = world(twoSeptembers(second));
      await loadSnapshot(ctx);
      const before = structuredClone([...ctx.gateway.tabs]);
      const error = await write(ctx).then(
        () => null,
        (thrown: unknown) => thrown,
      );
      expect(error).toBeInstanceOf(AppError);
      expect((error as AppError).message).toBe(REFUSED);
      expect((error as AppError).details).toBeUndefined();
      expect([...ctx.gateway.tabs]).toEqual(before);
    });

    it("still logs the next month, and any other month", async () => {
      const ctx = world(twoSeptembers(second));
      await logPayment(ctx, { month: OCT, portionId: "p1", amount: 5450, dateReceived: "2026-10-02" }, by);
      expect(cell(ctx.gateway, "Schedule", "A", 7)).toBe("Oct-26");
      expect(cell(ctx.gateway, "Schedule", "D", 7)).toBe(5450);
    });

    it("warns on Set up, with the rows", async () => {
      expect(await monthsCheck(world(twoSeptembers(second)))).toMatchObject({
        status: "warn",
        detail: expect.stringContaining("September 2026 is on rows 5 and 6, so its payments can't be saved."),
        fix: "Keep one row for each month: move anything you need onto one row, then delete the other.",
      });
    });
  });

  it("says it as a problem of the Sheet, so the undo sheet shows these words and not that the payment just changed", async () => {
    const ctx = world(twoSeptembers());
    const error = await undoPayment(ctx, { month: SEP, portionId: "p1", expected: ASHA }, by).catch((thrown: unknown) => thrown);
    const { code, message } = error as AppError;
    expect(classifyUndo({ kind: "answer", body: { ok: false, error: { code, message } } })).toEqual({ kind: "failed", message: REFUSED, refresh: false });
  });

  it("names three rows, and at most five months", async () => {
    const schedule = baseSchedule();
    for (let month = 1; month <= 7; month++) for (let row = 0; row < 3; row++) schedule.push(scheduleRow(monthCell("text", 2027, month), [null, null, null, null, null], schedule.length + 1));
    const { rows } = parseSchedule(schedule, PORTIONS, TOTAL_HEADER);
    expect(duplicateMonths(rows).slice(0, 2)).toEqual([
      { month: { year: 2027, month: 1 }, rows: [6, 7, 8] },
      { month: { year: 2027, month: 2 }, rows: [9, 10, 11] },
    ]);
    const { detail } = await monthsCheck(world(schedule));
    expect(detail).toContain("January 2027 is on rows 6, 7 and 8,");
    expect(detail).toContain("May 2027");
    expect(detail).not.toContain("June 2027 is");
    expect(detail).toContain("and 2 more months");
  });

  it("is not found on a Sheet that has none", async () => {
    expect(duplicateMonths(parseSchedule(baseSchedule(), PORTIONS, TOTAL_HEADER).rows)).toEqual([]);
    expect((await monthsCheck(world())).status).toBe("ok");
  });
});

describe("an amount or a count that is not a number", () => {
  /** September's row (5) with p1's three cells as given. */
  const with5 = (count: unknown, amount: unknown, tenant: unknown = "Asha") => {
    const schedule = baseSchedule();
    schedule[4].splice(1, 3, tenant, count, amount);
    return schedule;
  };
  const found = (schedule: unknown[][]) => (parseSchedule(schedule, PORTIONS, TOTAL_HEADER).cellsToFix ?? []).map((item) => item.cell);

  it.each<[string, unknown, unknown, string[]]>([
    ["a text amount", 3, "5,450", ["D5"]],
    ["a text amount with a note", 3, "5450 (part)", ["D5"]],
    ["a text count", "3rd", 5450, ["C5"]],
    ["both as text", "3", "5450", ["C5", "D5"]],
    ["a broken formula", "#REF!", "#REF!", ["C5", "D5"]],
    ["a count without an amount", 3, "", ["D5"]],
    ["an amount without a count", undefined, 5450, ["C5"]],
    ["an amount with spaces for a count", "  ", 5450, ["C5"]],
    ["a count beside a word", 3, "Vacant", ["D5"]],
    ["dashes", "-", "-", []],
    ["a word", "Vacant", "Vacant", []],
    ["nothing", "", "", []],
    ["numbers", 3, 5450, []],
    ["a fraction", 3, 5450.5, []],
  ])("finds the cells of %s", (_what, count, amount, cells) => {
    expect(found(with5(count, amount))).toEqual(cells);
  });

  it.each<[string, unknown, unknown, unknown, string[]]>([
    ["a zero amount with a blank count", "", 0, "", []],
    ["a zero amount with a dash count", "-", 0, "", []],
    ["a zero amount with a dash count and a dash tenant", "-", 0, "-", []],
    ["a zero count with a dash amount", 0, "-", "", []],
    ["zeros", 0, 0, "", []],
    ["a zero amount with a blank count beside a tenant", "", 0, "Asha", ["C5"]],
    ["a zero amount with a text count", "3rd", 0, "", ["C5"]],
    ["a zero count with a text amount", 0, "5,450", "", ["D5"]],
  ])("a vacant month typed by hand: %s", (_what, count, amount, tenant, cells) => {
    expect(found(with5(count, amount, tenant))).toEqual(cells);
  });

  it("says which month and portion, and is left out when there is nothing to fix", () => {
    expect(parseSchedule(with5(3, "5,450"), PORTIONS, TOTAL_HEADER).cellsToFix).toEqual([{ cell: "D5", month: SEP, portionId: "p1" }]);
    expect(parseSchedule(baseSchedule(), PORTIONS, TOTAL_HEADER)).not.toHaveProperty("cellsToFix");
  });

  it("does not change what counts as paid: the month stays unpaid until the cell is fixed", async () => {
    const view = await getMonthView(world(with5(3, "5,450")), SEP);
    expect(view.cards[0]).toMatchObject({ status: "pending", entry: null });
    expect(view.cellsToFix).toEqual([{ cell: "D5", month: SEP, portionId: "p1" }]);
    expect(await getMonthView(world(with5(3, "5,450")), { year: 2026, month: 8 })).not.toHaveProperty("cellsToFix");
    expect(await getMonthView(world(), SEP)).not.toHaveProperty("cellsToFix");
  });

  it("is refused by a log over it, which names the cell and never what it holds", async () => {
    const ctx = world(with5(3, "5,450"));
    await expect(logPayment(ctx, { month: SEP, portionId: "p1", amount: 5450, dateReceived: "2026-09-02" }, by)).rejects.toThrow(
      `${PORTIONS[0].name} already has incomplete data in row 5 of the Schedule tab (cell D5). Fix or clear it in the sheet first.`,
    );
    expect(cell(ctx.gateway, "Schedule", "D", 5)).toBe("5,450");
  });

  it("warns on Set up with the cell, never the text", async () => {
    const checks = await setUp(world(with5(3, "5,450")));
    expect(checks.map((check) => check.id)[3]).toBe("months");
    expect(checks[3]).toMatchObject({
      status: "warn",
      detail: expect.stringContaining("Cell D5 is not a number, so that month counts as unpaid."),
      fix: "Type the amount as a plain number, such as 5450.",
    });
    expect(JSON.stringify(checks)).not.toContain("5,450");
    expect((await setUp(world(with5("-", "-"))))[3].status).toBe("ok");
  });

  it("asks for a number for the count when the cell is a Count cell", async () => {
    const checks = await setUp(world(with5("3rd", 5450)));
    expect(checks[3]).toMatchObject({
      status: "warn",
      detail: expect.stringContaining("Cell C5 is not a number, so that month counts as unpaid."),
      fix: "Type a number for the count, such as 3.",
    });
    const both = await setUp(world(with5("3rd", "5,450")));
    expect(both[3].fix).toBe("Type a number for the count, such as 3. Type the amount as a plain number, such as 5450.");
  });

  it("lists at most five cells on Set up, and both warnings when a month is on two rows too", async () => {
    const schedule = twoSeptembers();
    schedule[3] = scheduleRow("Aug-26", [["Asha", 2, 5450], null, null, null, null], 4);
    for (const col of [2, 3, 5, 6, 8, 9]) schedule[3][col] = "5,450";
    const check = await monthsCheck(world(schedule));
    expect(check.detail).toContain("Cells C4, D4, F4, G4, I4 and 1 more are not numbers, so those months count as unpaid.");
    expect(check.detail).toContain("September 2026 is on rows 5 and 6");
    expect(check.fix).toContain("Keep one row for each month");
    expect(check.fix).toContain("Type the amounts as plain numbers, such as 5450.");
  });

  it("a Settings tab that cannot be read leaves the months check as it was", async () => {
    const ctx = world(with5(3, "5,450"));
    await loadSnapshot(ctx);
    ctx.gateway.tabs.get(SETTINGS_TAB)![1][0] = "not an id";
    const { checks } = await checkSheet(ctx.gateway, { scheduleTab: "Schedule", totalHeader: TOTAL_HEADER });
    expect(checks[3].status).toBe("ok");
  });
});
