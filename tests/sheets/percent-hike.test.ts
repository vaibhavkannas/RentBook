import { describe, expect, it, vi } from "vitest";
import { deriveMonthView } from "@/lib/domain/month-view";
import type { NamedTabsGateway } from "@/lib/sheets/named-tabs";
import { addPortion, reorderPortions } from "@/lib/sheets/portion-service";
import { loadSnapshot, saveSettings, type SheetsContext } from "@/lib/sheets/service";
import { ambiguousHikeRows, readSettings, SETTINGS_TAB, updateSettings } from "@/lib/sheets/settings-store";
import { checkSheet } from "@/lib/sheets/sheet-checks";
import { cell, FakeGateway } from "../support/fake-gateway";
import { baseSchedule, PORTIONS, settingsGrid, TOTAL_HEADER } from "../support/fixtures";

// Google keeps a hike typed as 5% as 0.05 and shows it with a % sign. The number alone cannot say whether 0.5 is half a percent or
// fifty, so for a hike of 1 or less (and only then) the app looks at what the cell shows.

type World = SheetsContext & { gateway: FakeGateway };

/** The hikes of p1, p2 and on (5 for one left out), the percent ones as [0.05, "%"]. */
function world(...hikes: (unknown | [number, "%"])[]): World {
  const settings = settingsGrid();
  const percentCells: string[] = [];
  hikes.forEach((hike, at) => {
    settings[at + 1][6] = Array.isArray(hike) ? hike[0] : hike;
    if (Array.isArray(hike)) percentCells.push(`${SETTINGS_TAB}!G${at + 2}`);
  });
  return {
    gateway: new FakeGateway({ Schedule: baseSchedule(), [SETTINGS_TAB]: settings }, { percentCells }),
    scheduleTab: "Schedule",
    totalHeader: TOTAL_HEADER,
  };
}
const pct = (value: number): [number, "%"] => [value, "%"];
const hikes = async (ctx: World) => Object.fromEntries((await readSettings(ctx.gateway)).map((portion) => [portion.id, portion.hikePercent]));
const update = (id: string, hikePercent: number) => ({ id, name: PORTIONS.find((portion) => portion.id === id)!.name, cycleLength: 11, hikePercent });
const shows = async (ctx: World, row: number) => (await ctx.gateway.getValues(SETTINGS_TAB, `G${row}`, "FORMATTED_VALUE"))[0]?.[0];

describe("reading a hike", () => {
  it("suggests the hiked rent for a hike typed as 5% exactly as for 5", async () => {
    for (const ctx of [world(5, pct(0.05)), world(5, 5)]) {
      const { rows, portions } = await loadSnapshot(ctx);
      expect(portions[1].hikePercent).toBe(5);
      expect(deriveMonthView(rows, portions, { year: 2026, month: 10 }).cards[1].next!.suggestedAmount).toBe(13335);
    }
  });

  it.each<[string, unknown, number]>([
    ["5%", pct(0.05), 5],
    ["7%, which is not exact as a fraction", pct(0.07), 7],
    ["5.5%", pct(0.055), 5.5],
    ["0.5%", pct(0.005), 0.5],
    ["12.25%", pct(0.1225), 12.25],
    ["100%", pct(1), 100],
    ["500%, a 5 typed into a cell that shows percents", pct(5), 5],
    ["0%", pct(0), 0],
    ["plain 5", 5, 5],
    ["plain 0.5", 0.5, 0.5],
    ["plain 0.05", 0.05, 0.05],
    ["plain 1", 1, 1],
    ["plain 0", 0, 0],
    ["nothing", "", 5],
  ])("reads %s as meant", async (_what, hike, read) => {
    const ctx = world(hike);
    expect((await hikes(ctx)).p1).toBe(read);
    expect((await loadSnapshot(ctx)).portions[0].hikePercent).toBe(read);
  });

  it("asks what the cells show only when a portion's hike is above 0 and not above 1", async () => {
    expect(ambiguousHikeRows(settingsGrid())).toEqual([]);
    const plain = world(5, 0, "", 7.5);
    await readSettings(plain.gateway);
    expect(plain.gateway.calls).toEqual(["getValues"]);
    const small = world(5, 0.5);
    await readSettings(small.gateway);
    expect(small.gateway.calls).toEqual(["getValues", "getValues"]);
    const grid = settingsGrid();
    grid[2][6] = 0.5;
    grid.push(["note", "", "", "", "", "", 0.5]);
    expect(ambiguousHikeRows(grid)).toEqual([3]);
  });

  it("fails, and does not guess, when what the cells show cannot be read", async () => {
    const ctx = world(pct(0.05));
    await loadSnapshot(ctx);
    const real = ctx.gateway.getValues.bind(ctx.gateway);
    vi.spyOn(ctx.gateway, "getValues").mockImplementation(async (tab, a1, render) => {
      if (render === "FORMATTED_VALUE") throw new Error("Google went away");
      return real(tab, a1, render);
    });
    await expect(loadSnapshot(ctx)).rejects.toThrow("Google went away");
  });
});

describe("saving a hike", () => {
  it.each([0.5, 1, 5, 0.05, 0.07, 100, 0])("a hike of %s is read back as it was saved, in a plain and in a percent cell", async (hike) => {
    for (const before of [5, 0.5, pct(0.05), pct(5), pct(0), ""]) {
      const ctx = world(before);
      const saved = await saveSettings(ctx, [update("p1", hike)]);
      expect(saved[0].hikePercent, JSON.stringify(before)).toBe(hike);
    }
  });

  it("keeps a cell that shows 5% showing a percent of the same size, and leaves the others alone", async () => {
    const ctx = world(pct(0.05), 5);
    await saveSettings(ctx, [update("p1", 7)]);
    expect(cell(ctx.gateway, SETTINGS_TAB, "G", 2)).toBe(0.07);
    expect(cell(ctx.gateway, SETTINGS_TAB, "G", 3)).toBe(5);
  });

  it("costs an ordinary save no more requests", async () => {
    const ctx = world(5);
    await updateSettings(ctx.gateway, [update("p1", 6)]);
    expect(ctx.gateway.calls).toEqual(["getValues", "updateValues"]);
  });

  it("says so when the cell still does not hold what was saved", async () => {
    const ctx = world(pct(5));
    await loadSnapshot(ctx);
    const real = ctx.gateway.updateValues.bind(ctx.gateway);
    let writes = 0;
    // The correction does not land.
    vi.spyOn(ctx.gateway, "updateValues").mockImplementation(async (cells) => {
      if (++writes === 1) await real(cells);
    });
    await expect(saveSettings(ctx, [update("p1", 0.5)])).rejects.toMatchObject({
      code: "conflict",
      message: `The hike of ${PORTIONS[0].name} may not have been saved. Check cell G2 of the Settings tab, then try again.`,
    });
    expect(writes).toBe(2);
  });

  it("adds a portion with a small hike to a row whose hike cell shows percents", async () => {
    const ctx = world();
    ctx.gateway.percentCells.add(`${SETTINGS_TAB}!G7`);
    await addPortion(ctx, { name: "Roof room", cycleLength: 11, hikePercent: 0.5 });
    expect((await hikes(ctx)).p6).toBe(0.5);
    expect(await shows(ctx, 7)).toBe("0.5%");
  });
});

describe("changing the order", () => {
  it.each<[string, unknown[], string[]]>([
    ["a percent and a plain cell", [pct(0.05), 7], ["p2", "p1", "p3", "p4", "p5"]],
    ["a percent cell and a small plain hike", [pct(0.05), 0.5], ["p2", "p1", "p3", "p4", "p5"]],
    ["two percent cells", [pct(0.05), pct(0.07)], ["p2", "p1", "p3", "p4", "p5"]],
    ["a cell showing 500% and a small plain hike", [pct(5), 0.5, 1], ["p3", "p2", "p1", "p4", "p5"]],
    ["one that stays, inside the block", [pct(0.05), pct(0.5), 0.5], ["p3", "p2", "p1", "p4", "p5"]],
    ["a blank cell and a percent cell", ["", pct(0.08)], ["p2", "p1", "p3", "p4", "p5"]],
  ])("keeps every portion's hike with %s", async (_what, given, order) => {
    const ctx = world(...given);
    const before = await hikes(ctx);
    const { portions } = await reorderPortions(ctx, { ids: order });
    expect(portions.map((portion) => portion.id)).toEqual(order);
    expect(await hikes(ctx)).toEqual(before);
  });

  it("leaves percent cells that change places showing their percents, and a blank hike blank", async () => {
    const ctx = world(pct(0.05), pct(0.07), "", 6);
    await reorderPortions(ctx, { ids: ["p2", "p1", "p4", "p3", "p5"] });
    expect(["2", "3", "4", "5"].map((row) => cell(ctx.gateway, SETTINGS_TAB, "G", Number(row)))).toEqual([0.07, 0.05, 6, ""]);
  });
});

describe("the hike on Set up", () => {
  const check = async (ctx: World) => {
    await loadSnapshot(ctx);
    const { checks } = await checkSheet(ctx.gateway as FakeGateway & Partial<NamedTabsGateway>, { scheduleTab: "Schedule", totalHeader: TOTAL_HEADER });
    expect(checks).toHaveLength(11);
    return checks.find((item) => item.id === "portion-settings")!;
  };

  it("warns, with the cell, about a hike below 1% or above 100%", async () => {
    expect(await check(world(5, 0.05))).toMatchObject({
      status: "warn",
      detail: "The hike in cell G3 (0.05%) looks wrong. A hike is usually from 1% to 100%.",
      fix: "Type it as a plain number, such as 5 for 5%.",
    });
    expect((await check(world(500))).detail).toContain("cell G2 (500%)");
    expect(await check(world(0.5, 5, 500))).toMatchObject({ detail: "The hikes in cells G2 (0.5%) and G4 (500%) look wrong. A hike is usually from 1% to 100%." });
  });

  it("is content with 5%, 5, 0, 1, 100 and a blank", async () => {
    expect((await check(world(pct(0.05), 5, 0, 1, 100))).status).toBe("ok");
    expect((await check(world(""))).status).toBe("ok");
  });
});
