import { describe, expect, it } from "vitest";
import { loadSnapshot, logPayment, type SheetsContext } from "@/lib/sheets/service";
import { SETTINGS_TAB } from "@/lib/sheets/settings-store";
import { cell, FakeGateway } from "../support/fake-gateway";
import { baseSchedule, settingsGrid, TOTAL_HEADER } from "../support/fixtures";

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
