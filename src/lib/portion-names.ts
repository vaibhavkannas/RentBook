import { headerKey } from "@/lib/sheets/headers";

/**
 * Two portions must not have the same name: the New tenant list would show two choices that look alike, and the Payments Log is
 * matched by the name. The rule is one for adding a portion and for renaming one, on the screen and on the server, so it lives here:
 * names are the same when they differ only in capitals and spaces. No server code is imported.
 */
export const samePortionName = (a: string, b: string): boolean => headerKey(a) === headerKey(b);

type Named = { id: string; name: string; inactive?: boolean };

/**
 * The first portion in `wanted` that is renamed to a name another portion has: its place in `wanted`, and that other portion. The
 * names compared are the ones after the save, so two portions can swap names. A portion whose name stays as it is stored is never the
 * answer: a Sheet that already has two alike must not stop a change of a hike. Null when there is none.
 */
export function takenPortionName(
  wanted: readonly { id: string; name: string }[],
  stored: readonly Named[],
): { index: number; other: Named } | null {
  const after = stored.map((portion) => ({ ...portion, name: wanted.find((item) => item.id === portion.id)?.name ?? portion.name }));
  for (const [index, { id, name }] of wanted.entries()) {
    if (stored.some((portion) => portion.id === id && portion.name.trim() === name.trim())) continue;
    const other = after.find((portion) => portion.id !== id && samePortionName(portion.name, name));
    if (other !== undefined) return { index, other: { ...other, name: other.name.trim() } };
  }
  return null;
}

/** What is said beside the name of a portion that is renamed to one `other` has. */
export const nameTakenMessage = (other: { name: string; inactive?: boolean }): string =>
  other.inactive
    ? `There is already a portion called "${other.name}" (switched off). Choose a different name.`
    : `There is already a portion called "${other.name}". Choose a different name.`;
