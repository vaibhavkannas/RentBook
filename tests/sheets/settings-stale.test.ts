import { describe, expect, it, vi } from "vitest";
import type { PortionConfig } from "@/lib/domain/types";
import { AppError } from "@/lib/errors";
import { onPortions, parseSettingsRows, reconcileRows, reconcileSeen, rowFromPortion, settingsBodyFrom } from "@/lib/settings-input";
import { addPortion } from "@/lib/sheets/portion-service";
import { getSettings, saveSettings, type SheetsContext } from "@/lib/sheets/service";
import { sameNameRows, SETTINGS_TAB, type SettingsUpdate } from "@/lib/sheets/settings-store";
import { checkSheet } from "@/lib/sheets/sheet-checks";
import { cell, FakeGateway } from "../support/fake-gateway";
import { baseSchedule, PORTIONS, settingsGrid, settingsGridWithActive, TOTAL_HEADER } from "../support/fixtures";

// Portion settings saved from a page that is out of date, and a name another portion has. Each goes from the form's own rows to the
// FakeGateway, so what is asserted is what the Sheet then holds.

type World = SheetsContext & { gateway: FakeGateway };
const world = (settings: unknown[][] = settingsGrid()): World => ({
  gateway: new FakeGateway({ Schedule: baseSchedule(), [SETTINGS_TAB]: settings }),
  scheduleTab: "Schedule",
  totalHeader: TOTAL_HEADER,
});

/** A Portion settings page: what it was drawn with, and what it sends once `typed` is typed over its rows. */
async function openPage(ctx: World) {
  let seen: PortionConfig[] = onPortions(await getSettings(ctx));
  let rows = seen.map(rowFromPortion);
  return {
    type(id: string, patch: Partial<ReturnType<typeof rowFromPortion>>) {
      rows = rows.map((row) => (row.id === id ? { ...row, ...patch } : row));
    },
    bringUpToDate(portions: PortionConfig[]) {
      [rows, seen] = [reconcileRows(rows, portions, seen), reconcileSeen(rows, portions, seen)];
    },
    body(): SettingsUpdate[] {
      const parsed = parseSettingsRows(rows);
      if (!parsed.ok) throw new Error(parsed.message);
      return settingsBodyFrom(parsed.portions, seen).portions;
    },
  };
}

const refusal = async (promise: Promise<unknown>): Promise<AppError> => {
  const error = await promise.then(() => null, (thrown: unknown) => thrown);
  expect(error).toBeInstanceOf(AppError);
  return error as AppError;
};
const snapshot = (ctx: World) => JSON.stringify(ctx.gateway.tabs.get(SETTINGS_TAB));

describe("a Portion settings page that is out of date", () => {
  it("cannot put an old hike back with a rename: it is refused, and nothing is written", async () => {
    const ctx = world();
    const old = await openPage(ctx);
    const other = await openPage(ctx);
    other.type("p1", { hike: "8" });
    await saveSettings(ctx, other.body());
    old.type("p1", { name: "Renamed" });
    const before = snapshot(ctx);
    const error = await refusal(saveSettings(ctx, old.body()));
    expect(error.code).toBe("conflict");
    expect(error.message).toBe(
      `The settings of ${PORTIONS[0].name} were changed since this page was opened, so nothing was saved. Tap another tab at the bottom of the screen and come back, then try again.`,
    );
    expect(snapshot(ctx)).toBe(before);
    expect(cell(ctx.gateway, SETTINGS_TAB, "G", 2)).toBe(8);
  });

  it.each<[string, number, unknown]>([
    ["the name", 1, "Typed in the Sheet"],
    ["the cycle", 5, 6],
    ["the cycle, made blank", 5, ""],
    ["the hike", 6, 8],
  ])("is refused when %s was changed in the Sheet itself, for a portion nobody typed in too", async (_what, col, value) => {
    const ctx = world();
    const old = await openPage(ctx);
    ctx.gateway.tabs.get(SETTINGS_TAB)![3][col] = value;
    old.type("p1", { name: "Renamed" });
    const before = snapshot(ctx);
    expect((await refusal(saveSettings(ctx, old.body()))).code).toBe("conflict");
    expect(snapshot(ctx)).toBe(before);
  });

  it("saves when nothing changed, for a blank name, a name with spaces, a hike shown as a percent and a count that never resets", async () => {
    const grid = settingsGrid();
    grid[1][1] = "";
    grid[2][1] = " Rear room ";
    grid[3][5] = "";
    grid[4][6] = 0.07;
    const ctx = world(grid);
    ctx.gateway.percentCells.add(`${SETTINGS_TAB}!G5`);
    const page = await openPage(ctx);
    page.type("p5", { hike: "6" });
    const saved = await saveSettings(ctx, page.body());
    expect(saved.map((portion) => portion.hikePercent)).toEqual([5, 5, 5, 7, 6]);
  });

  it("does not refuse the same save again after its answer was lost", async () => {
    const ctx = world();
    const page = await openPage(ctx);
    page.type("p1", { name: "Renamed", hike: "8" });
    await saveSettings(ctx, page.body());
    const again = await saveSettings(ctx, page.body());
    expect(again[0]).toMatchObject({ name: "Renamed", hikePercent: 8 });
  });

  it("takes the new values where nothing was typed when the page is brought up to date, and is still refused where something was", async () => {
    const ctx = world();
    const page = await openPage(ctx);
    page.type("p1", { name: "Renamed" });
    ctx.gateway.tabs.get(SETTINGS_TAB)![2][6] = 9;
    page.bringUpToDate(await getSettings(ctx));
    const saved = await saveSettings(ctx, page.body());
    expect(saved[0].name).toBe("Renamed");
    expect(saved[1].hikePercent).toBe(9);

    page.bringUpToDate(saved);
    page.type("p1", { name: "Renamed again" });
    ctx.gateway.tabs.get(SETTINGS_TAB)![1][6] = 8;
    page.bringUpToDate(await getSettings(ctx));
    expect((await refusal(saveSettings(ctx, page.body()))).code).toBe("conflict");
    expect(cell(ctx.gateway, SETTINGS_TAB, "G", 2)).toBe(8);
  });
});

describe("a name another portion has", () => {
  const twin = PORTIONS[1].name;
  const renamed = async (ctx: World, id: string, name: string) => {
    const page = await openPage(ctx);
    page.type(id, { name });
    return saveSettings(ctx, page.body());
  };

  it.each([twin, twin.toUpperCase(), `  ${twin.replace(" ", "  ")} `])("is refused for a rename, beside the field, before anything is written: %j", async (name) => {
    const ctx = world();
    await getSettings(ctx);
    const before = snapshot(ctx);
    const update = vi.spyOn(ctx.gateway, "updateValues");
    const error = await refusal(renamed(ctx, "p1", name));
    expect(error).toMatchObject({ code: "validation", details: { field: "portions.0.name" } });
    expect(error.message).toBe(`There is already a portion called "${twin}". Choose a different name.`);
    expect(error.logMessage).toBe("Another portion already has that name.");
    expect(update).not.toHaveBeenCalled();
    expect(snapshot(ctx)).toBe(before);
  });

  it("is refused when that portion is switched off, or has only its id for a name", async () => {
    const off = await refusal(renamed(world(settingsGridWithActive({ p2: "No" })), "p1", twin));
    expect(off.message).toBe(`There is already a portion called "${twin}" (switched off). Choose a different name.`);
    const grid = settingsGrid();
    grid[2][1] = "";
    expect((await refusal(renamed(world(grid), "p1", "P2"))).message).toContain('called "p2"');
  });

  it("lets two portions swap names, and one change its own capitals", async () => {
    const ctx = world();
    const page = await openPage(ctx);
    page.type("p1", { name: twin });
    page.type("p2", { name: PORTIONS[0].name });
    expect((await saveSettings(ctx, page.body())).slice(0, 2).map((portion) => portion.name)).toEqual([twin, PORTIONS[0].name]);
    expect((await renamed(ctx, "p1", twin.toUpperCase()))[0].name).toBe(twin.toUpperCase());
  });

  it("does not stop a new hike, or the rename that puts it right, in a Sheet that has two alike already", async () => {
    const grid = settingsGrid();
    grid[1][1] = twin;
    const ctx = world(grid);
    const page = await openPage(ctx);
    page.type("p1", { hike: "8" });
    expect((await saveSettings(ctx, page.body()))[0].hikePercent).toBe(8);
    expect((await renamed(ctx, "p1", "Its own"))[0].name).toBe("Its own");
  });

  it("does not put the name of the other portion in the log when a portion is added either", async () => {
    const error = await refusal(addPortion(world(), { name: twin, cycleLength: 11, hikePercent: 9 }));
    expect(error.logMessage).toBe("Another portion already has that name.");
  });
});

describe("two portions with one name, on Set up", () => {
  const check = async (grid: unknown[][]) => {
    const { checks } = await checkSheet(world(grid).gateway, { scheduleTab: "Schedule", totalHeader: TOTAL_HEADER });
    return checks.find((item) => item.id === "settings")!;
  };

  it("warns with their rows", async () => {
    const grid = settingsGrid();
    grid[3][1] = ` ${String(grid[1][1]).toUpperCase()}`;
    expect(sameNameRows(grid)).toEqual([2, 4]);
    const found = await check(grid);
    expect(found.status).toBe("warn");
    expect(found.detail).toContain("The portions in rows 2 and 4 share a name with another portion, so they can't be told apart.");
    expect(found.detail).not.toContain(String(PORTIONS[0].name));
    expect(found.fix).toBe("Give each portion its own name in column B.");
  });

  it("says it along with an Active cell that is not Yes or No", async () => {
    const grid = settingsGridWithActive({ p2: "x" });
    grid[3][1] = grid[1][1];
    const found = await check(grid);
    expect(found.detail).toMatch(/Cell H3 is not Yes or No.*rows 2 and 4/);
    expect(found.fix).toMatch(/column B/);
  });

  it("is content with names that differ, and does not count a note under the table", async () => {
    const grid = settingsGrid();
    grid.push(["note", grid[1][1]]);
    expect(sameNameRows(grid)).toEqual([]);
    expect((await check(grid)).status).toBe("ok");
  });
});
