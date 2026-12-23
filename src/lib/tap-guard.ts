/** How long after a sheet has gone a tap on what was under it is ignored: longer than the gap of a double tap. */
export const TAP_GUARD_MS = 350;

/**
 * A sheet goes on the first tap of a double tap, and its buttons sit over the tab bar and the cards, so the second tap would press
 * whatever was under it. This lays a clear cover over the page for a moment to take that tap. It is above the tab bar (z-30) and
 * under the sheets (z-40), the toasts and the notices (z-50), so all of those can still be used, and it stops no key press.
 */
export function guardTaps(): void {
  const cover = document.createElement("div");
  cover.setAttribute("aria-hidden", "true");
  cover.setAttribute("data-tap-guard", "");
  cover.setAttribute("class", "fixed inset-0 z-35");
  document.body.appendChild(cover);
  setTimeout(() => cover.parentNode?.removeChild(cover), TAP_GUARD_MS);
}
