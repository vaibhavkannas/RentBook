/** A cell's content as text: a cell with nothing in it is "". */
export const text = (value: unknown) => (value === undefined || value === null ? "" : String(value));

/** How long a text typed in the Sheet is, for the server log, which never carries the text itself: "16 characters". */
export const lengthOf = (typed: unknown) => `${text(typed).length} characters`;

/** True for a cell with nothing in it, or only spaces. */
export const isBlankCell = (cell: unknown) => cell === undefined || cell === null || String(cell).trim() === "";
