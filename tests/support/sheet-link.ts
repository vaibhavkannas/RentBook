/** The markup without the one address the owner's Sheet link holds (the Sheet's id is allowed nowhere else on a page). */
export function withoutSheetLink(html: string, sheetId: string): string {
  return html.replaceAll(`https://docs.google.com/spreadsheets/d/${sheetId}/edit`, "");
}
