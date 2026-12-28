import { describe, expect, it } from "vitest";
import { decideUndo, requestsSince, stampTime, type PaymentLogLine } from "@/lib/domain/new-tenant-undo";
import { isWithdrawn } from "@/lib/domain/tenancy";
import { parsedRows, tenancyRow } from "../support/fixtures";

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

describe("decideUndo and a tenant whose move-out is still to come, or was cancelled", () => {
  const month = { year: 2026, month: 10 };
  const request = { savedAt: "2026-10-05T05:00:00.000Z", loggedBy: "owner@example.com", dateReceived: "2026-10-05", tenant: "Farid" };
  const rows = parsedRows([2026, 9, [["Asha", 3, 5450]]], [2026, 10, [["Farid", 1, 5000]]]);
  const decide = (tenancies: ReturnType<typeof tenancyRow>[]) =>
    decideUndo({ rows, month, portionId: "p1", tenant: "Farid", tenancies, requests: [request], tenancyLog: [] });

  it("leaves a leaving tenancy alone: a future Move-out date is never a withdrawn row, and not a closing of the request", () => {
    const leaving = tenancyRow({ moveOut: "2027-03-15", updatedAt: "2026-10-06T05:00:00.000Z" });
    expect(isWithdrawn(leaving)).toBe(false);
    expect(decide([leaving])).toEqual({ withdraw: [], reopen: [] });
  });

  it("leaves a tenancy whose future move-out was cancelled alone, even when it was saved at the request's moment", () => {
    const cancelled = tenancyRow({ moveOut: "", updatedAt: "2026-10-07T05:00:00.000Z" });
    expect(decide([cancelled])).toEqual({ withdraw: [], reopen: [] });
  });
});
