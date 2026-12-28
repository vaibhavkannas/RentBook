// The address of the owner's Google Sheet, for a plain link that opens it in a new tab (or the Sheets app on a phone).
// Google does not let its Sheets be shown inside another page, so the app links to it and never embeds it.

/**
 * What a Sheet's id looks like: letters, digits, hyphens and underscores, at least 10 of them. The Set up check for
 * SHEET_ID is weaker: it refuses only a "/", a ":" or "docs.google.", so an odd id passes it (and Set up says the id looks
 * unusual). This pattern is stricter, because the id is put in an address.
 */
const SHEET_ID = /^[A-Za-z0-9_-]{10,100}$/;

/**
 * The address that opens the Sheet, or null when there is no valid id (nothing set, a pasted address, any odd character):
 * then there is no link at all. The id is never put in an address unless it passed.
 */
export function sheetUrl(id: string | undefined | null): string | null {
  const trimmed = id?.trim();
  if (!trimmed || !SHEET_ID.test(trimmed)) return null;
  return `https://docs.google.com/spreadsheets/d/${trimmed}/edit`;
}

/** What the link says. */
export const SHEET_LINK_LABEL = "Open Google Sheet";
