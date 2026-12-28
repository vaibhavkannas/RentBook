import { describe, expect, it } from "vitest";
import { requestsSince, stampTime, type PaymentLogLine } from "@/lib/domain/new-tenant-undo";

describe("stampTime: only a time this app wrote counts", () => {
  it.each([
    ["2026-11-05T10:00:00.000Z", Date.UTC(2026, 10, 5, 10)],
    ["2026-11-05T10:00:00+05:30", Date.UTC(2026, 10, 5, 4, 30)],
  ])("reads %s", (stamp, time) => {
    expect(stampTime(stamp)).toBe(time);
  });

  it.each(["", "soon", "0", "1", "46331.5", "Nov 2026", "5/11/2026 10:00", "2026-11-05", "1762336800000", " 2026-11-05T10:00:00Z", "2026-13-05T10:00:00Z"])(
    "treats %j as no stamp at all",
    (stamp) => {
      expect(stampTime(stamp)).toBeNull();
    },
  );
});

describe("requestsSince", () => {
  const line = (action: string, savedAt: string, tenant = "Farid", over: Partial<PaymentLogLine> = {}): PaymentLogLine => ({
    savedAt, month: "2026-11", portion: "Ground floor", tenant, count: 1, dateReceived: "2026-11-05", loggedBy: "o", action, ...over,
  });

  it("goes back to the newest Undone row of the month and portion, newest first", () => {
    const lines = [line("Logged", "t1", "Dev"), line("Undone", "t2", "Dev"), line("Logged", "t3", "Gita"), line("Edited", "t4", "Hari")];
    expect(requestsSince(lines, "Ground floor", { year: 2026, month: 11 }).map((r) => r.tenant)).toEqual(["Hari", "Gita"]);
  });

  it("ignores other months and portions, and payments that are not the first", () => {
    const lines = [
      line("Undone", "t0", "Dev", { month: "2026-10" }),
      line("Logged", "t1", "A", { portion: "Rear" }),
      line("Logged", "t2", "B", { count: 2 }),
      line("Logged", "t3", "C", { month: "2026-10" }),
      line("Logged", "t4", "D"),
    ];
    expect(requestsSince(lines, "Ground floor", { year: 2026, month: 11 }).map((r) => r.tenant)).toEqual(["D"]);
  });
});
