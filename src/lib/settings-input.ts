import type { PortionConfig } from "@/lib/domain/types";

export type SettingsRowInput = {
  id: string;
  name: string;
  cycle: string;
  never: boolean;
  hike: string;
};

export type SettingsPayload = {
  id: string;
  name: string;
  cycleLength: number | null;
  hikePercent: number;
};

/** Which field of a row is wrong: the settings form's own names for them. */
export type SettingsField = "name" | "cycle" | "hike";

export type ParsedSettings =
  | { ok: true; portions: SettingsPayload[] }
  | { ok: false; message: string; rowId: string; field: SettingsField };

const MAX_CYCLE = 120;

/**
 * Turns the settings form's text fields into the request body, or says what is
 * wrong, and in which field of which row, so the form can show it under that field. The fields are looked at in the
 * order they are on the screen (name, payments per cycle, hike), row by row. A mistyped cycle length must never become
 * "count never resets": only the checkbox can do that.
 */
export function parseSettingsRows(rows: SettingsRowInput[]): ParsedSettings {
  const portions: SettingsPayload[] = [];
  for (const row of rows) {
    const refuse = (field: SettingsField, message: string): ParsedSettings => ({ ok: false, message, rowId: row.id, field });

    const name = row.name.trim();
    if (name.length === 0 || name.length > 60) return refuse("name", "Portion name must be 1 to 60 characters.");

    let cycleLength: number | null = null;
    if (!row.never) {
      const cycle = row.cycle.trim();
      if (!/^\d+$/.test(cycle) || Number(cycle) < 1 || Number(cycle) > MAX_CYCLE) {
        return refuse(
          "cycle",
          `Payments per cycle must be a whole number from 1 to ${MAX_CYCLE}. To stop the count resetting, tick "Count never resets".`,
        );
      }
      cycleLength = Number(cycle);
    }

    const hike = row.hike.trim();
    if (!/^\d+(\.\d+)?$/.test(hike) || Number(hike) > 100) {
      return refuse("hike", "Hike must be a number from 0 to 100. Use a dot for decimals, like 5.5.");
    }

    portions.push({ id: row.id, name, cycleLength, hikePercent: Number(hike) });
  }
  return { ok: true, portions };
}

/** The form's row for a portion, from what the Sheet holds. A portion with no cycle ticks "Count never resets" and leaves the usual 11 behind it. */
export const rowFromPortion = (p: PortionConfig): SettingsRowInput => ({
  id: p.id,
  name: p.name,
  cycle: p.cycleLength === null ? "11" : String(p.cycleLength),
  never: p.cycleLength === null,
  hike: String(p.hikePercent),
});

/** The portions that are on: the form edits those only. A switched-off portion has its own place on the screen. */
export const onPortions = (portions: readonly PortionConfig[]): PortionConfig[] => portions.filter((portion) => !portion.inactive);

/** Whether the row still says what `portion` does: nothing was typed in it, or it was typed back. */
const isUntouched = (row: SettingsRowInput, portion: PortionConfig): boolean => {
  const stored = rowFromPortion(portion);
  return row.name === stored.name && row.never === stored.never && (row.never || row.cycle === stored.cycle) && row.hike === stored.hike;
};

/**
 * The form's rows after the portions changed (one was added, switched off or on, the order was saved, or the page was brought up to
 * date): a row for each portion that is on, in the order of `portions`. A portion that has something typed in its row and not yet
 * saved keeps it; one whose row still says what the form had for it (`seen`), or that has no row, gets a row from what the Sheet
 * holds; a portion that is off or gone loses its row.
 */
export function reconcileRows(
  current: readonly SettingsRowInput[],
  portions: readonly PortionConfig[],
  seen: readonly PortionConfig[] = [],
): SettingsRowInput[] {
  return onPortions(portions).map((portion) => {
    const row = current.find((item) => item.id === portion.id);
    const before = seen.find((item) => item.id === portion.id);
    return row === undefined || (before !== undefined && isUntouched(row, before)) ? rowFromPortion(portion) : row;
  });
}

/**
 * What the rows of `reconcileRows` started from, for the same change: the new portion, but the old one for a row that keeps what
 * was typed. The form sends it with the row, so that a portion changed elsewhere since the typing began is refused by the server and
 * not overwritten by the fields the person never touched.
 */
export function reconcileSeen(
  current: readonly SettingsRowInput[],
  portions: readonly PortionConfig[],
  seen: readonly PortionConfig[],
): PortionConfig[] {
  return onPortions(portions).map((portion) => {
    const row = current.find((item) => item.id === portion.id);
    const before = seen.find((item) => item.id === portion.id);
    return row === undefined || before === undefined || isUntouched(row, before) ? portion : before;
  });
}

/** The body of the save: what each row says, with what it started from (`expected`), as the server compares it with the Sheet. */
export function settingsBodyFrom(rows: readonly SettingsPayload[], seen: readonly PortionConfig[]) {
  return {
    portions: rows.map((row) => {
      const before = seen.find((portion) => portion.id === row.id);
      return before === undefined
        ? row
        : { ...row, expected: { name: before.name, cycleLength: before.cycleLength, hikePercent: before.hikePercent } };
    }),
  };
}
