import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/server/auth-guard", () => ({ getViewer: async () => null }));

import { detectMonthCodec } from "@/lib/domain/month-codec";
import { AppError, sheetStructure } from "@/lib/errors";
import { handle } from "@/lib/server/http";
import { describeError, errorLogFields, messageForLog } from "@/lib/server/log";
import { addPortion, setPortionActive } from "@/lib/sheets/portion-service";
import { columnsOf, parseSchedule } from "@/lib/sheets/schedule";
import { loadSnapshot, type SheetsContext } from "@/lib/sheets/service";
import { inferPortions, parseSettings, SETTINGS_TAB } from "@/lib/sheets/settings-store";
import { getPortionTenants, saveTenancy } from "@/lib/sheets/tenancy-service";
import { parseTenancies, TENANT_HEADERS, TENANTS_TAB } from "@/lib/sheets/tenants-store";
import { FakeGateway } from "../support/fake-gateway";
import { baseSchedule, PORTIONS, settingsGrid, TOTAL_HEADER } from "../support/fixtures";
import { captureLogs, type LogSpies } from "../support/logs";
import { withoutComments } from "../support/source-scan";

// The server log never carries what is typed in the Sheet: a cell in the wrong place can hold a tenant's name and phone. The
// person still sees the short quote of the cell to fix; the log line says where it is and how long the text is.

const CANARY = "Asha 98450 00000";
const LENGTH = `${CANARY.length} characters`;

let logs: LogSpies;
beforeEach(() => {
  logs = captureLogs();
});
afterEach(() => {
  vi.restoreAllMocks();
});

/** Every line that was logged, its message as text (a quote inside a JSON line is written with a backslash). */
const allLines = () => [logs.info, logs.warn, logs.error].flatMap((spy) => spy.mock.calls.flat()).map((line) => String(line).replaceAll('\\"', '"')).join("\n");

function thrownBy(run: () => unknown): AppError {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(AppError);
    return error as AppError;
  }
  throw new Error("nothing was thrown");
}

const schedule = (change: (grid: unknown[][]) => void) => {
  const grid = baseSchedule();
  change(grid);
  return grid;
};
const settings = (change: (grid: unknown[][]) => void) => {
  const grid = settingsGrid();
  change(grid);
  return grid;
};
const withHeader = (at: number, header: string) => PORTIONS.map((portion, index) => (index === at ? { ...portion, countHeader: header } : portion));

/** Each place a message quotes the Sheet: what throws it, what the log line must say, and what the person is told. */
const PLACES: [string, () => unknown, RegExp, string][] = [
  [
    "a Month cell",
    () => parseSchedule(schedule((grid) => (grid[3][0] = CANARY)), PORTIONS, TOTAL_HEADER),
    /Schedule row 4, column A/,
    `Row 4 of the Schedule tab has "${CANARY}" in the Month column, which RentBook cannot read as a month. Change it to a month such as "Oct-26", or clear the cell.`,
  ],
  [
    "a portion's header that is missing",
    () => parseSchedule(baseSchedule(), withHeader(1, CANARY), TOTAL_HEADER),
    /Count header of portion 2/,
    `Header "${CANARY}" was not found in the Schedule tab. Check the spelling in the Schedule header row (row 3) and in the Settings tab.`,
  ],
  [
    "a portion's header that is there twice",
    () => parseSchedule(schedule((grid) => grid[2].push(CANARY, CANARY)), withHeader(1, CANARY), TOTAL_HEADER),
    /Count header of portion 2/,
    `Header "${CANARY}" appears more than once in the Schedule tab.`,
  ],
  [
    "the total's header",
    () => parseSchedule(baseSchedule(), PORTIONS, CANARY),
    /TOTAL_HEADER/,
    `Header "${CANARY}" was not found in the Schedule tab. Check the spelling in the Schedule header row (row 3) and in TOTAL_HEADER.`,
  ],
  [
    "a column two portions share",
    () => parseSchedule(schedule((grid) => (grid[2][2] = CANARY)), withHeader(0, CANARY).map((portion, at) => (at === 1 ? { ...portion, countHeader: CANARY } : portion)), TOTAL_HEADER),
    /column C/,
    `Portion "p2" and "p1" both use the column headed "${CANARY}". Fix the header names in the Settings tab.`,
  ],
  [
    "a total that is a portion's column",
    () => parseSchedule(schedule((grid) => (grid[2][2] = CANARY)), withHeader(0, CANARY), CANARY),
    /column C/,
    `Portion "p1" and "${CANARY}" both use the column headed "${CANARY}". Fix the header names in the Settings tab.`,
  ],
  [
    "a portion with no columns",
    () => columnsOf(parseSchedule(baseSchedule(), PORTIONS, TOTAL_HEADER).layout, CANARY),
    /no columns/,
    `The Schedule tab has no columns for the portion "${CANARY}".`,
  ],
  [
    "a header that looks like a Tenant",
    () => inferPortions(["Month", `Tenant ${CANARY}`]),
    /column B/,
    `"Tenant ${CANARY}" looks like a Tenant column but is not named like one. Use Tenant, Tenant2, Tenant3 and so on.`,
  ],
  [
    "a portion id",
    () => parseSettings(settings((grid) => (grid[2][0] = CANARY))),
    /Settings row 3/,
    `Settings row 3: the portion id "${CANARY}" can only use letters, numbers, - and _, up to 20 characters.`,
  ],
  [
    "a Tenants header",
    () => parseTenancies([TENANT_HEADERS.map((header, at) => (at === 4 ? CANARY : header))]),
    /"Move-in date" in column E/,
    `The Tenants tab must have "Move-in date" in column E (found "${CANARY}"). Columns A to O must keep the 15 Tenants headers in their original order; extra columns may go to the right.`,
  ],
  [
    "the sample of the month style",
    () => detectMonthCodec(CANARY),
    /Month column/,
    `Could not read the Month column format from "${CANARY}". Expected a date or text like "Oct-26".`,
  ],
];

describe("a sheet-structure error that quotes the Sheet", () => {
  it.each(PLACES)("%s: the person sees the text, the log says where it is and how long", async (_place, run, where, said) => {
    const error = thrownBy(run);
    expect(error.code).toBe("sheet-structure");
    expect(error.message).toBe(said);

    const answer = await handle(async () => {
      run();
      return {};
    }, new Request("http://localhost/api/payments"));
    const body = await answer.json();
    expect(body.error.message).toBe(said);
    expect(JSON.stringify(body)).not.toContain("logMessage");
    for (const line of [allLines(), errorLogFields(error, "A page").message!, messageForLog(error), describeError(error)]) {
      expect(line).not.toContain("Asha");
      expect(line).not.toContain("98450");
      expect(line).toMatch(where);
      expect(line).toMatch(/\d+ characters/);
    }
  });

  it("gives the true length of the text", () => {
    expect(messageForLog(thrownBy(PLACES[0][1]))).toContain(LENGTH);
    const long = "x".repeat(300);
    expect(messageForLog(thrownBy(() => detectMonthCodec(long)))).toContain("300 characters");
  });

  it("names the rows of a repeated id, and the column of a repeated header, without the text", () => {
    const twice = thrownBy(() => parseSettings(settings((grid) => ([grid[1][0], grid[3][0]] = ["Asha", "asha"]))));
    expect(twice.message).toBe('Settings rows 2 and 4 both use the portion id "Asha". Give each portion its own id.');
    expect(messageForLog(twice)).not.toMatch(/asha/i);
    expect(messageForLog(twice)).toMatch(/Settings rows 2 and 4/);

    const header = thrownBy(() => inferPortions(["Month", "Tenant 98450", "Count", "Amount", "Tenant 98450", "Count2", "Amount2"]));
    expect(header.message).toContain('Header "Tenant 98450" appears more than once');
    expect(messageForLog(header)).not.toContain("98450");
    expect(messageForLog(header)).toMatch(/column E/);

    const alone = thrownBy(() => inferPortions(["Month", "Tenant 98450", "Notes"]));
    expect(alone.message).toBe('"Tenant 98450" must be followed by a Count and an Amount column in the Schedule tab.');
    expect(messageForLog(alone)).not.toContain("98450");
    expect(messageForLog(alone)).toMatch(/column B/);
  });

  it("logs a message that quotes nothing as it is", () => {
    const error = thrownBy(() => parseSettings([]));
    expect(messageForLog(error)).toBe(error.message);
    expect(sheetStructure("Plain.").logMessage).toBeUndefined();
  });
});

describe("the errors made again from one that quotes the Sheet", () => {
  function world(tabs: Record<string, unknown[][]>): SheetsContext {
    return { gateway: new FakeGateway({ Schedule: baseSchedule(), [SETTINGS_TAB]: settingsGrid(), ...tabs }), scheduleTab: "Schedule", totalHeader: TOTAL_HEADER };
  }
  const newPortion = { name: "Roof room", cycleLength: 11, hikePercent: 5 };
  const wrongTenants = () => world({ [TENANTS_TAB]: [TENANT_HEADERS.map((header, at) => (at === 4 ? CANARY : header))] });

  async function rejected(run: Promise<unknown>): Promise<AppError> {
    const error = await run.then(
      () => null,
      (thrown: unknown) => thrown,
    );
    expect(error).toBeInstanceOf(AppError);
    return error as AppError;
  }

  it.each([
    ["a portion change on a Schedule that cannot be read", () => addPortion(world({ Schedule: schedule((grid) => (grid[3][0] = CANARY)) }), newPortion), /Schedule row 4/],
    ["adding a portion with a wrong Tenants header", () => addPortion(wrongTenants(), newPortion), /Tenants tab/],
    ["switching a portion off with a wrong Tenants header", () => setPortionActive(wrongTenants(), { id: "p4", active: false, today: "2026-10-02" }), /Tenants tab/],
    [
      "saving a tenancy with a wrong Tenants header",
      () => saveTenancy(wrongTenants(), { portionId: "p1", tenant: "Asha", fields: { moveIn: "2026-01-15" } }, { now: new Date("2026-10-02T10:00:00Z"), updatedBy: "owner@example.com" }),
      /Tenants tab/,
    ],
  ])("%s still quotes it to the person and never to the log", async (_what, run, where) => {
    const error = await rejected(run());
    expect(error.message).toContain(CANARY);
    expect(messageForLog(error)).not.toContain("98450");
    expect(messageForLog(error)).toMatch(where);
  });

  it("keeps the text for the log out of what a page is given to show", async () => {
    const ctx = wrongTenants();
    expect((await loadSnapshot(ctx)).tenantsProblem).toContain(CANARY);
    expect(JSON.stringify(await getPortionTenants(ctx, "p1"))).not.toContain("16 characters");
  });
});

describe("the source", () => {
  const LIB = fileURLToPath(new URL("../../src/lib", import.meta.url));

  /** The arguments of the call whose opening bracket is at `open`, split at the commas that are not inside brackets or strings. */
  function argumentsAt(source: string, open: number): string[] {
    const args: string[] = [];
    let depth = 0;
    let from = open + 1;
    let quote: string | null = null;
    for (let at = open; at < source.length; at++) {
      const char = source[at];
      if (quote !== null) {
        if (char === "\\") at++;
        else if (char === quote) quote = null;
      } else if (char === '"' || char === "'" || char === "`") quote = char;
      else if ("([{".includes(char)) depth++;
      else if (")]}".includes(char)) {
        depth--;
        if (depth === 0) return [...args, source.slice(from, at)].filter((arg) => arg.trim() !== "");
      } else if (char === "," && depth === 1) {
        args.push(source.slice(from, at));
        from = at + 1;
      }
    }
    return args;
  }

  it("gives the log its own words wherever a sheet-structure message is built from the Sheet", () => {
    const missing: string[] = [];
    let quoting = 0;
    for (const file of (readdirSync(LIB, { recursive: true }) as string[]).filter((name) => /\.tsx?$/.test(name))) {
      const source = withoutComments(readFileSync(path.join(LIB, file), "utf8"));
      for (const call of source.matchAll(/(?<!const )\bsheetStructure\(/g)) {
        const args = argumentsAt(source, call.index + call[0].length - 1);
        if (!/shorten\(|String\(|\$\{(?:header|name|id|first\.id|portionId|quoted)\}|tenantsProblem\b|problem\b/.test(args[0])) continue;
        quoting++;
        if (args.length < 2) missing.push(`${file}: ${args[0].trim().slice(0, 80)}`);
      }
    }
    expect(missing).toEqual([]);
    expect(quoting).toBeGreaterThanOrEqual(12);
  });
});
