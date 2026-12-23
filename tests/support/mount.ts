import { page, send, type FakeElement } from "./dom";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import MonthScreen from "@/components/MonthScreen";
import { ToastProvider } from "@/components/ui/Toast";
import type { MonthView } from "@/lib/domain/types";

/**
 * The month screen alive, inside the toast provider as in the root layout, for tests of what a person does with it: tap, type,
 * and read what is there. Such a test mocks `next/navigation` and `next/link` itself (a mock works only in the test's own file),
 * stubs `fetch` and uses fake timers.
 */
export function mountMonth(monthKey: string, today: string) {
  const box = page.createElement("div");
  page.body.appendChild(box);
  const root = createRoot(box as unknown as Element);

  const named = (within: FakeElement, name: string | RegExp) =>
    within.all().find((element) => element.tagName === "BUTTON" && (typeof name === "string" ? element.textContent.trim() === name : name.test(element.textContent)));

  return {
    /** Draws the screen with these views, as a load of the page does. Null draws another page: the toasts stay, the screen goes. */
    draw: (views: Record<string, MonthView> | null) =>
      act(async () =>
        root.render(
          createElement(
            ToastProvider,
            null,
            views && createElement(MonthScreen, { monthKey, currentKey: monthKey, today, renderedAt: 0, views, attention: null, problem: null }),
          ),
        ),
      ),
    unmount: async () => {
      await act(async () => root.unmount());
      page.body.removeChild(box);
    },
    /** What the open sheet says, or "" when none is open. */
    sheetText: () => page.querySelector("dialog")?.textContent ?? "",
    /** The open sheet. */
    sheet: () => {
      const dialog = page.querySelector("dialog");
      if (!dialog) throw new Error("No sheet is open");
      return dialog;
    },
    /** The row of a portion. */
    card: (name: string) => {
      const row = box.all().find((element) => element.tagName === "LI" && element.textContent.includes(name));
      if (!row) throw new Error(`No row of ${name}`);
      return row;
    },
    /** What the summary card above the rows says. */
    summary: () => box.all().find((element) => element.getAttribute("aria-label") === "Month summary")?.textContent ?? "",
    /** The region the toasts are in; it is always there, and empty when there is no toast. */
    toast: () => box.all().filter((element) => element.getAttribute("role") === "status").at(-1)!,
    /** The input or select of the open sheet whose label starts with these words. */
    field: (label: string) => {
      const holder = page.querySelector("dialog")?.all().find((element) => element.tagName === "LABEL" && element.textContent.startsWith(label));
      const found = holder?.all().find((element) => element.tagName === "INPUT" || element.tagName === "SELECT");
      if (!found) throw new Error(`No field ${label}`);
      return found;
    },
    /** The clear cover that takes the second tap of a double tap, while it is on the page. */
    tapGuard: () => page.body.all().find((element) => element.hasAttribute("data-tap-guard")) ?? null,
    has: (within: FakeElement, name: string | RegExp) => named(within, name) !== undefined,
    /** What has focus. */
    focused: () => page.activeElement,
    /** Taps a button that shows an icon, by its label. */
    pressIcon: (label: string) =>
      act(async () => void send(box.all().find((element) => element.getAttribute("aria-label") === label)!, "click")),
    /** Taps a button; one that submits a form submits it. */
    press: async (within: FakeElement, name: string | RegExp) => {
      const button = named(within, name);
      if (!button) throw new Error(`No button ${name} in "${within.textContent}"`);
      if (button.hasAttribute("disabled")) throw new Error(`The button ${name} is disabled`);
      await act(async () => {
        const click = send(button, "click");
        if (click.defaultPrevented || button.getAttribute("type") !== "submit") return;
        let form = button.parentNode as FakeElement | null;
        while (form && form.tagName !== "FORM") form = form.parentNode as FakeElement | null;
        if (form) send(form, "submit");
      });
    },
    /** Types over what an input holds. */
    type: (input: FakeElement, value: string) =>
      act(async () => {
        // Past React's own watch on the property, as a person's typing is.
        Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), "value")!.set!.call(input, value);
        send(input, "input");
      }),
  };
}
