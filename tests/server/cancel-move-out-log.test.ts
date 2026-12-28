import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SheetsContext } from "@/lib/sheets/service";
import { FakeGateway } from "../support/fake-gateway";
import { baseSchedule, TOTAL_HEADER } from "../support/fixtures";
import { captureLogs, loggedLines, type LogSpies } from "../support/logs";

// A refusal of Cancel move-out is logged by the route as one line. A tenant's name, a phone number or a note must never be in it.

const state = vi.hoisted(() => ({ ctx: null as unknown }));
const auth = vi.hoisted(() => vi.fn());

vi.mock("@/auth", () => ({ auth }));
vi.mock("next/server", () => ({ connection: async () => {} }));
vi.mock("@/lib/server/context", () => ({ getSheetsContext: () => state.ctx }));
vi.mock("@/lib/server/freshness", () => ({ markWritten: vi.fn(async () => undefined), readWrittenAt: vi.fn(async () => undefined) }));

import { POST } from "@/app/api/tenancies/cancel-move-out/route";
import { getSettings } from "@/lib/sheets/service";
import { appendTenancy } from "@/lib/sheets/tenants-store";

let logs: LogSpies;
beforeEach(async () => {
  logs = captureLogs();
  process.env.ALLOWED_EMAILS = "owner@example.com";
  vi.stubEnv("AUTH_SECRET", "a-test-secret-that-is-at-least-32-characters-long");
  vi.stubEnv("AUTH_GOOGLE_ID", "client-id");
  vi.stubEnv("AUTH_GOOGLE_SECRET", "client-secret");
  auth.mockResolvedValue({ user: { email: "owner@example.com" } });
  const fake = new FakeGateway({ Schedule: baseSchedule() });
  const ctx: SheetsContext = { gateway: fake, scheduleTab: "Schedule", totalHeader: TOTAL_HEADER };
  await getSettings(ctx);
  await appendTenancy(ctx.gateway, {
    id: "t-1", portionId: "p1", tenant: "Asha", phone: "98765 43210", moveIn: "2026-01-15", agreementEnd: "", advance: null, advanceDate: "",
    advanceStatus: null, refund: null, deductions: null, notes: "secret note", moveOut: "2026-01-20", updatedBy: "owner@example.com",
    updatedAt: "2026-01-15T05:00:00.000Z",
  });
  state.ctx = ctx;
});
afterEach(() => {
  for (const spy of Object.values(logs)) spy.mockRestore();
  vi.unstubAllEnvs();
  delete process.env.ALLOWED_EMAILS;
});

describe("a cancel refused because the day has come", () => {
  it("tells the owner who, and logs a line with no tenant name, phone or note in it", async () => {
    const res = await POST(
      new Request("http://localhost/api/tenancies/cancel-move-out", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id: "t-1", expectedUpdatedAt: "2026-01-15T05:00:00.000Z" }),
      }),
    );
    expect(res.status).toBe(409);
    expect((await res.json()).error.message).toContain("Asha has already moved out");
    const everything = JSON.stringify([loggedLines(logs.info), logs.warn.mock.calls, logs.error.mock.calls]);
    expect(everything).toContain("api-error");
    for (const secret of ["Asha", "98765", "secret note"]) expect(everything).not.toContain(secret);
  });
});
