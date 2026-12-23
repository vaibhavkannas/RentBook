import { describe, expect, it, vi } from "vitest";
import {
  monthFromAddress,
  monthHref,
  monthPickerCells,
  neighbourMonth,
  openMonth,
  sheetKey,
  shouldCloseOnBackdrop,
  shouldStartSwipe,
  swipeDirection,
  trapTabIndex,
} from "@/lib/month-nav";

describe("monthPickerCells", () => {
  it("lists the twelve months of a year", () => {
    const cells = monthPickerCells(2026);
    expect(cells).toHaveLength(12);
    expect(cells[0]).toEqual({ key: "2026-01", label: "Jan" });
    expect(cells[9]).toEqual({ key: "2026-10", label: "Oct" });
    expect(cells[11]).toEqual({ key: "2026-12", label: "Dec" });
  });
});

describe("monthHref", () => {
  it("links the current month to the plain home page and others with a month", () => {
    expect(monthHref("2026-10", "2026-10")).toBe("/");
    expect(monthHref("2026-11", "2026-10")).toBe("/?month=2026-11");
  });
});

describe("openMonth", () => {
  const router = () => ({ push: vi.fn(), replace: vi.fn(), back: vi.fn() });

  it("replaces the history entry instead of adding one, so Back does not walk through every month visited", () => {
    const r = router();
    openMonth(r, "2026-11", "2026-10");
    expect(r.replace).toHaveBeenCalledTimes(1);
    expect(r.replace).toHaveBeenCalledWith("/?month=2026-11");
    expect(r.push).not.toHaveBeenCalled();
    expect(r.back).not.toHaveBeenCalled();
  });

  it("goes to the plain home page for the current month (the Today pill)", () => {
    const r = router();
    openMonth(r, "2026-10", "2026-10");
    expect(r.replace).toHaveBeenCalledWith("/");
    expect(r.push).not.toHaveBeenCalled();
  });
});

describe("swipeDirection", () => {
  it("swiping left goes to the next month and right to the previous", () => {
    expect(swipeDirection(-90, 5)).toBe("next");
    expect(swipeDirection(90, -5)).toBe("prev");
  });
  it("ignores short swipes", () => {
    expect(swipeDirection(-59, 0)).toBeNull();
    expect(swipeDirection(40, 0)).toBeNull();
  });
  it("ignores mostly vertical movement", () => {
    expect(swipeDirection(-80, 70)).toBeNull();
    expect(swipeDirection(70, -80)).toBeNull();
  });
  it("counts a drag of exactly 60 px", () => {
    expect(swipeDirection(-60, 0)).toBe("next");
    expect(swipeDirection(60, 0)).toBe("prev");
    expect(swipeDirection(-59.9, 0)).toBeNull();
  });
  it("counts a drag at exactly the 1.5 ratio and ignores one just under it", () => {
    expect(swipeDirection(-90, 60)).toBe("next");
    expect(swipeDirection(90, -60)).toBe("prev");
    expect(swipeDirection(-90, 61)).toBeNull();
    expect(swipeDirection(90, -61)).toBeNull();
  });
  it("honours a custom minimum distance", () => {
    expect(swipeDirection(-30, 0, 30)).toBe("next");
    expect(swipeDirection(-29, 0, 30)).toBeNull();
  });
});

describe("shouldStartSwipe", () => {
  it("starts with one finger and no dialog open", () => {
    expect(shouldStartSwipe(1, false)).toBe(true);
  });
  it("never starts while a dialog is open, wherever the finger lands", () => {
    expect(shouldStartSwipe(1, true)).toBe(false);
  });
  it("ignores a pinch or any multi-finger touch", () => {
    expect(shouldStartSwipe(2, false)).toBe(false);
    expect(shouldStartSwipe(3, false)).toBe(false);
  });
  it("ignores a touch event with no touches", () => {
    expect(shouldStartSwipe(0, false)).toBe(false);
  });
});

describe("trapTabIndex", () => {
  it("lets Tab move normally between controls", () => {
    expect(trapTabIndex(5, 0, false)).toBeNull();
    expect(trapTabIndex(5, 2, false)).toBeNull();
    expect(trapTabIndex(5, 3, true)).toBeNull();
  });
  it("wraps Tab from the last control to the first", () => {
    expect(trapTabIndex(5, 4, false)).toBe(0);
  });
  it("wraps Shift+Tab from the first control to the last", () => {
    expect(trapTabIndex(5, 0, true)).toBe(4);
  });
  it("pulls focus in when it is on the dialog itself or outside it", () => {
    expect(trapTabIndex(5, -1, false)).toBe(0);
    expect(trapTabIndex(5, -1, true)).toBe(4);
  });
  it("does nothing when there is nothing to focus", () => {
    expect(trapTabIndex(0, -1, false)).toBeNull();
  });
});

describe("sheetKey", () => {
  it("changes with the month so a sheet cannot survive a month change", () => {
    expect(sheetKey("2026-10", "log", "p1")).not.toBe(sheetKey("2026-11", "log", "p1"));
  });
  it("changes with the mode and the portion", () => {
    expect(sheetKey("2026-10", "log", "p1")).not.toBe(sheetKey("2026-10", "edit", "p1"));
    expect(sheetKey("2026-10", "log", "p1")).not.toBe(sheetKey("2026-10", "log", "p2"));
    expect(sheetKey("2026-10", "new-tenant", null)).not.toBe(sheetKey("2026-10", "new-tenant", "p1"));
  });
  it("is stable for the same inputs", () => {
    expect(sheetKey("2026-10", "log", "p1")).toBe(sheetKey("2026-10", "log", "p1"));
  });
});

describe("shouldCloseOnBackdrop", () => {
  it("closes when the press went down and up on the backdrop itself", () => {
    expect(
      shouldCloseOnBackdrop({ downOnBackdrop: true, upOnBackdrop: true, clickOnBackdrop: true }),
    ).toBe(true);
  });
  it("does not close for a drag that started inside the panel and ended on the backdrop", () => {
    expect(
      shouldCloseOnBackdrop({ downOnBackdrop: false, upOnBackdrop: true, clickOnBackdrop: true }),
    ).toBe(false);
  });
  it("does not close for a drag that started on the backdrop and ended inside the panel", () => {
    expect(
      shouldCloseOnBackdrop({ downOnBackdrop: true, upOnBackdrop: false, clickOnBackdrop: true }),
    ).toBe(false);
  });
  it("does not close for a click that landed on something inside the panel", () => {
    expect(
      shouldCloseOnBackdrop({ downOnBackdrop: true, upOnBackdrop: true, clickOnBackdrop: false }),
    ).toBe(false);
  });
});

describe("monthFromAddress", () => {
  it("reads the month the address names", () => {
    expect(monthFromAddress("?month=2026-03", "2026-10")).toBe("2026-03");
    expect(monthFromAddress("?foo=1&month=2025-12", "2026-10")).toBe("2025-12");
  });

  it("is the current month when the address names none, or names something that is not a month", () => {
    expect(monthFromAddress("", "2026-10")).toBe("2026-10");
    expect(monthFromAddress("?month=", "2026-10")).toBe("2026-10");
    expect(monthFromAddress("?month=2026-13", "2026-10")).toBe("2026-10");
    expect(monthFromAddress("?month=latest", "2026-10")).toBe("2026-10");
  });

  it("is the current month when the address names a year the app does not support", () => {
    for (const key of ["0999-05", "1999-12", "2101-01", "9999-12"]) {
      expect(monthFromAddress(`?month=${key}`, "2026-10"), key).toBe("2026-10");
    }
  });
});

describe("neighbourMonth", () => {
  it("is the month before or after", () => {
    expect(neighbourMonth("2026-10", 1)).toBe("2026-11");
    expect(neighbourMonth("2026-01", -1)).toBe("2025-12");
    expect(neighbourMonth("2100-11", 1)).toBe("2100-12");
    expect(neighbourMonth("2000-02", -1)).toBe("2000-01");
  });
  it("is null past either end of the months the app supports, and for what is not a month", () => {
    expect(neighbourMonth("2100-12", 1)).toBeNull();
    expect(neighbourMonth("2000-01", -1)).toBeNull();
    expect(neighbourMonth("abc", 1)).toBeNull();
  });
  it("still leads back from either end", () => {
    expect(neighbourMonth("2100-12", -1)).toBe("2100-11");
    expect(neighbourMonth("2000-01", 1)).toBe("2000-02");
  });
});
