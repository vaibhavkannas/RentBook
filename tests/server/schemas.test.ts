import { describe, expect, it } from "vitest";
import type { ZodType } from "zod";
import {
  addPortionBody,
  historyRetryBody,
  moveOutBody,
  paymentBody,
  portionActiveBody,
  portionOrderBody,
  prepareBody,
  settingsBody,
  tenancyBody,
  tenancyLogRowSchema,
} from "@/lib/server/schemas";

/** The first problem a schema finds with `value`, as "path: message", or null when it is fine. */
function problem(schema: ZodType, value: unknown): string | null {
  const result = schema.safeParse(value);
  if (result.success) return null;
  const issue = result.error.issues[0];
  return `${issue.path.join(".")}: ${issue.message}`;
}

const payment = { month: "2026-10", portionId: "p1", amount: 5450, dateReceived: "2026-10-05" };
const tenancy = { portionId: "p1", tenant: "Asha", fields: { moveIn: "2026-10-01" } };
const moveOut = { id: "t-1", expectedUpdatedAt: "2026-10-01T00:00:00.000Z", moveOut: "2026-12-31" };
const seen = { name: "Ground floor", cycleLength: 11, hikePercent: 5 };
const settings = { portions: [{ id: "p1", ...seen, expected: seen }] };

describe("paymentBody", () => {
  it("takes a date received from 2000 to 2100", () => {
    expect(problem(paymentBody, payment)).toBeNull();
    expect(problem(paymentBody, { ...payment, dateReceived: "2000-01-01" })).toBeNull();
    expect(problem(paymentBody, { ...payment, dateReceived: "2100-12-31" })).toBeNull();
  });

  it("refuses a date received outside 2000 to 2100, or not a real day", () => {
    expect(problem(paymentBody, { ...payment, dateReceived: "1999-12-31" })).toBe(
      "dateReceived: Date received must be a date from 2000 to 2100.",
    );
    expect(problem(paymentBody, { ...payment, dateReceived: "2101-01-01" })).toBe(
      "dateReceived: Date received must be a date from 2000 to 2100.",
    );
    expect(problem(paymentBody, { ...payment, dateReceived: "2026-02-30" })).toBe(
      "dateReceived: Date received isn't a real date.",
    );
  });

  it("takes the amount only as a number, never as text in a program's form", () => {
    for (const amount of ["1e5", "0x10", "5450", null]) expect(paymentBody.safeParse({ ...payment, amount }).success, String(amount)).toBe(false);
  });

  it("says in plain words that a month is not a month, and what to do", () => {
    for (const month of ["Oct", "2026-13", "2026-1", "2026-10-05", "", "0999-05", "1999-12", "2101-01"]) {
      expect(problem(paymentBody, { ...payment, month }), month).toBe(
        "month: That month isn't valid. Open it again from the month screen.",
      );
    }
    for (const month of ["2026-12", "2000-01", "2100-12"]) expect(problem(paymentBody, { ...payment, month }), month).toBeNull();
  });

  it("treats a date received that is far too long as not a real date, in the same words", () => {
    expect(problem(paymentBody, { ...payment, dateReceived: "x".repeat(201) })).toBe(
      "dateReceived: Date received isn't a real date.",
    );
  });

  it("trims a new tenant's name and takes 1 to 60 characters", () => {
    expect(paymentBody.parse({ ...payment, newTenantName: "  Hari  " }).newTenantName).toBe("Hari");
    expect(paymentBody.parse({ ...payment, newTenantName: "x".repeat(60) }).newTenantName).toHaveLength(60);
    expect(problem(paymentBody, { ...payment, newTenantName: "x".repeat(61) })).toBe(
      "newTenantName: Tenant name must be 1 to 60 characters.",
    );
    expect(problem(paymentBody, { ...payment, newTenantName: "  " })).toBe(
      "newTenantName: Tenant name must be 1 to 60 characters.",
    );
  });

  it("refuses control characters in a new tenant's name", () => {
    for (const newTenantName of ["Ha\nri", "Ha\tri", "Ha\u0000ri", "Ha\u001bri", "Ha\u2028ri"]) {
      expect(problem(paymentBody, { ...payment, newTenantName }), JSON.stringify(newTenantName)).toBe(
        "newTenantName: Tenant name cannot have line breaks or other control characters.",
      );
    }
  });

  it("checks the new tenant's details too", () => {
    const details = (tenancyFields: object) => ({ ...payment, newTenantName: "Hari", tenancy: tenancyFields });
    expect(problem(paymentBody, details({ moveIn: "2026-10-01", phone: "98765 43210", notes: "a\nb" }))).toBeNull();
    expect(problem(paymentBody, details({ moveIn: "1999-01-01" }))).toBe(
      "tenancy.moveIn: Move-in date must be a date from 2000 to 2100.",
    );
    expect(problem(paymentBody, details({ moveIn: "2026-10-01", phone: "98765\n43210" }))).toBe(
      "tenancy.phone: Phone cannot have line breaks or other control characters.",
    );
  });
});

describe("tenancyBody", () => {
  it("takes the tenant's name trimmed, 1 to 60 characters, with no control characters", () => {
    expect(tenancyBody.parse({ ...tenancy, tenant: " Asha " }).tenant).toBe("Asha");
    expect(problem(tenancyBody, { ...tenancy, tenant: "" })).toBe("tenant: Tenant name must be 1 to 60 characters.");
    expect(problem(tenancyBody, { ...tenancy, tenant: "a".repeat(61) })).toBe(
      "tenant: Tenant name must be 1 to 60 characters.",
    );
    expect(problem(tenancyBody, { ...tenancy, tenant: "As\nha" })).toBe(
      "tenant: Tenant name cannot have line breaks or other control characters.",
    );
  });

  describe("the tenant name on an edit and on a create", () => {
    // An edit sends back the name stored in the Tenants tab, which the service ignores. A hand-typed row can hold a name
    // a create would refuse, and that must not stop the owner from editing the phone, notes or dates.
    const hardNames = {
      "a name over 60 characters": "x".repeat(61),
      "a name over 100 characters": "x".repeat(150),
      "a name with a line break": "Asha\nK",
      "a name with a control character": "Asha\u0000K",
      "a blank name": "   ",
      "an empty name": "",
    };
    const edit = (tenant: string) => ({ ...tenancy, tenant, id: "t-1", expectedUpdatedAt: "2026-10-01T00:00:00.000Z" });

    it.each(Object.entries(hardNames))("accepts %s on an edit, and passes it on as it was stored", (_label, tenant) => {
      expect(problem(tenancyBody, edit(tenant))).toBeNull();
      expect(tenancyBody.parse(edit(tenant)).tenant).toBe(tenant);
    });

    it.each(Object.entries(hardNames))("refuses %s on a create", (_label, tenant) => {
      expect(problem(tenancyBody, { ...tenancy, tenant })).toMatch(/^tenant: Tenant name /);
    });

    it("still bounds the name on an edit, so a huge text is refused", () => {
      expect(problem(tenancyBody, edit("x".repeat(201)))).toBe("tenant: Tenant name is too long.");
    });

    it("still checks the rest of an edit: the fields, and expectedUpdatedAt", () => {
      expect(problem(tenancyBody, { ...edit("x".repeat(61)), fields: { moveIn: "1999-12-31" } })).toBe(
        "fields.moveIn: Move-in date must be a date from 2000 to 2100.",
      );
      expect(problem(tenancyBody, { ...tenancy, tenant: "x".repeat(61), id: "t-1" })).toBe(
        "expectedUpdatedAt: This page is out of date. Tap another tab at the bottom of the screen and come back, then try again.",
      );
    });
  });

  it("takes a phone of up to 30 characters on one line", () => {
    const fields = (phone: string) => ({ ...tenancy, fields: { moveIn: "2026-10-01", phone } });
    expect(tenancyBody.parse(fields(" 98765 43210 ")).fields.phone).toBe("98765 43210");
    expect(problem(tenancyBody, fields("9".repeat(31)))).toBe("fields.phone: Phone can have at most 30 characters.");
    expect(problem(tenancyBody, fields("98765\t43210"))).toBe(
      "fields.phone: Phone cannot have line breaks or other control characters.",
    );
  });

  it("takes notes of up to 500 characters, with line breaks but no other control characters", () => {
    const fields = (notes: string) => ({ ...tenancy, fields: { moveIn: "2026-10-01", notes } });
    expect(tenancyBody.parse(fields("  Paid by cheque.\nCall in May.  ")).fields.notes).toBe(
      "Paid by cheque.\nCall in May.",
    );
    expect(problem(tenancyBody, fields("n".repeat(501)))).toBe("fields.notes: Notes can have at most 500 characters.");
    expect(problem(tenancyBody, fields("a\u0000b"))).toBe(
      "fields.notes: Notes cannot have control characters other than line breaks.",
    );
  });

  it("takes tenancy dates from 2000 to 2100: move-in, agreement end and advance date", () => {
    const fields = (more: object) => ({ ...tenancy, fields: { moveIn: "2026-10-01", ...more } });
    expect(problem(tenancyBody, fields({ agreementEnd: "2100-12-31", advanceDate: "2000-01-01" }))).toBeNull();
    expect(problem(tenancyBody, { ...tenancy, fields: { moveIn: "1999-12-31" } })).toBe(
      "fields.moveIn: Move-in date must be a date from 2000 to 2100.",
    );
    expect(problem(tenancyBody, fields({ agreementEnd: "2101-01-01" }))).toBe(
      "fields.agreementEnd: Agreement end must be a date from 2000 to 2100.",
    );
    expect(problem(tenancyBody, fields({ advanceDate: "1980-05-05" }))).toBe(
      "fields.advanceDate: Advance date must be a date from 2000 to 2100.",
    );
  });

  it("still takes a blank agreement end and advance date, and leaves a blank move-in to the service to explain", () => {
    expect(problem(tenancyBody, { ...tenancy, fields: { moveIn: "2026-10-01", agreementEnd: "", advanceDate: " " } })).toBeNull();
    expect(problem(tenancyBody, { ...tenancy, fields: { moveIn: "" } })).toBe("fields.moveIn: Move-in date is required.");
  });

  it("takes the id and expectedUpdatedAt a person was shown, up to 200 characters, and refuses a longer one", () => {
    const edit = { ...tenancy, id: "t-1", expectedUpdatedAt: "2026-10-01T00:00:00.000Z" };
    expect(problem(tenancyBody, { ...edit, id: "t".repeat(200), expectedUpdatedAt: "x".repeat(200) })).toBeNull();
    expect(problem(tenancyBody, { ...edit, id: "t".repeat(201) })).toMatch(/^id: /);
    expect(problem(tenancyBody, { ...edit, expectedUpdatedAt: "x".repeat(201) })).toMatch(/^expectedUpdatedAt: /);
  });

  it("still needs expectedUpdatedAt when an id is given", () => {
    expect(problem(tenancyBody, { ...tenancy, id: "t-1" })).toBe(
      "expectedUpdatedAt: This page is out of date. Tap another tab at the bottom of the screen and come back, then try again.",
    );
  });
});

describe("moveOutBody", () => {
  it("takes the id and expectedUpdatedAt a person was shown, up to 200 characters, and refuses a longer one", () => {
    expect(problem(moveOutBody, { ...moveOut, id: "t".repeat(200), expectedUpdatedAt: "x".repeat(200) })).toBeNull();
    expect(problem(moveOutBody, { ...moveOut, id: "t".repeat(201) })).toMatch(/^id: /);
    expect(problem(moveOutBody, { ...moveOut, expectedUpdatedAt: "x".repeat(201) })).toMatch(/^expectedUpdatedAt: /);
  });

  it("takes a move-out date from 2000 to 2100", () => {
    expect(problem(moveOutBody, moveOut)).toBeNull();
    expect(problem(moveOutBody, { ...moveOut, moveOut: "2101-01-01" })).toBe(
      "moveOut: Move-out date must be a date from 2000 to 2100.",
    );
    expect(problem(moveOutBody, { ...moveOut, moveOut: "" })).toBe("moveOut: Move-out date is required.");
  });

  it("takes notes of up to 500 characters, with line breaks but no other control characters", () => {
    expect(moveOutBody.parse({ ...moveOut, notes: " Left the keys.\nAdvance returned. " }).notes).toBe(
      "Left the keys.\nAdvance returned.",
    );
    expect(problem(moveOutBody, { ...moveOut, notes: "n".repeat(501) })).toBe(
      "notes: Notes can have at most 500 characters.",
    );
    expect(problem(moveOutBody, { ...moveOut, notes: "a\u0007b" })).toBe(
      "notes: Notes cannot have control characters other than line breaks.",
    );
  });
});

describe("moveOutBody: a move-out with no details on file", () => {
  const record = { portionId: "p1", tenant: "Asha", moveOut: "2026-10-20" };

  it("takes the portion, the tenant, the day and notes, with no id", () => {
    expect(moveOutBody.parse(record)).toEqual(record);
    expect(moveOutBody.parse({ ...record, tenant: "  Asha ", notes: " Left the keys.\nAdvance returned. " })).toEqual({
      portionId: "p1",
      tenant: "Asha",
      moveOut: "2026-10-20",
      notes: "Left the keys.\nAdvance returned.",
    });
  });

  it("still takes the body for details on file as it was, and gives back only what it was sent", () => {
    const full = { ...moveOut, advanceStatus: "Refunded", refund: 18000, deductions: 2000, notes: "Left the keys" };
    expect(moveOutBody.parse(full)).toEqual(full);
    expect(moveOutBody.parse(moveOut)).toEqual(moveOut);
    expect(Object.keys(moveOutBody.parse(moveOut)).sort()).toEqual(["expectedUpdatedAt", "id", "moveOut"]);
  });

  it("is the details on file when it has an id, whatever else it carries", () => {
    expect(moveOutBody.parse({ ...moveOut, portionId: "p1", tenant: "Asha" })).toEqual(moveOut);
  });

  it("leaves out what only a move-out of details on file has", () => {
    expect(moveOutBody.parse({ ...record, refund: 5, deductions: 6, advanceStatus: "Held", expectedUpdatedAt: undefined })).toEqual(record);
  });

  it("refuses a body that has neither an id nor a portion and a tenant, saying the page is out of date", () => {
    const outOfDate = "This page is out of date. Tap another tab at the bottom of the screen and come back, then try again.";
    expect(problem(moveOutBody, { moveOut: "2026-10-20" })).toBe(`id: ${outOfDate}`);
    expect(problem(moveOutBody, { portionId: "p1", moveOut: "2026-10-20" })).toBe(`id: ${outOfDate}`);
    expect(problem(moveOutBody, { tenant: "Asha", moveOut: "2026-10-20" })).toBe(`id: ${outOfDate}`);
    expect(problem(moveOutBody, { ...moveOut, expectedUpdatedAt: undefined })).toBe(`expectedUpdatedAt: ${outOfDate}`);
  });

  it("takes the Schedule's own tenant name as the page sends it, even one a new tenant could not be given", () => {
    // The name is the one the Sheet holds, which may have been typed by hand: long, or with a line break. It is the Schedule's
    // name being matched, not a name the owner types now, so it is only bounded (as the update of a tenancy's name is).
    const long = "a".repeat(70);
    expect(moveOutBody.parse({ ...record, tenant: long })).toEqual({ ...record, tenant: long });
    expect(moveOutBody.parse({ ...record, tenant: "  As\nha " })).toEqual({ ...record, tenant: "As\nha" });
    expect(problem(moveOutBody, { ...record, tenant: "a".repeat(201) })).toBe("tenant: Tenant name is too long.");
  });

  it("refuses a tenant name that is blank", () => {
    expect(problem(moveOutBody, { ...record, tenant: "   " })).toBe("tenant: Tenant name is required.");
    expect(problem(moveOutBody, { ...record, tenant: "" })).toBe("tenant: Tenant name is required.");
  });

  it("refuses a portion id that is empty or over 20 characters, and a day that is not a real one", () => {
    expect(problem(moveOutBody, { ...record, portionId: "" })).toMatch(/^portionId: /);
    expect(problem(moveOutBody, { ...record, portionId: "p".repeat(21) })).toMatch(/^portionId: /);
    expect(problem(moveOutBody, { ...record, moveOut: "2026-02-30" })).toBe("moveOut: Move-out date isn't a real date.");
    expect(problem(moveOutBody, { ...record, moveOut: "2101-01-01" })).toBe("moveOut: Move-out date must be a date from 2000 to 2100.");
    expect(problem(moveOutBody, { ...record, moveOut: "" })).toBe("moveOut: Move-out date is required.");
  });

  it("refuses notes over 500 characters", () => {
    expect(problem(moveOutBody, { ...record, notes: "n".repeat(501) })).toBe("notes: Notes can have at most 500 characters.");
  });
});

describe("settingsBody", () => {
  it("takes portion names trimmed, 1 to 60 characters, with no control characters", () => {
    const named = (name: string) => ({ portions: [{ ...settings.portions[0], name }] });
    expect(settingsBody.parse(named("  Ground floor ")).portions[0].name).toBe("Ground floor");
    expect(problem(settingsBody, named(""))).toBe("portions.0.name: Portion name must be 1 to 60 characters.");
    expect(problem(settingsBody, named("a".repeat(61)))).toBe("portions.0.name: Portion name must be 1 to 60 characters.");
    expect(problem(settingsBody, named("Ground\nfloor"))).toBe(
      "portions.0.name: Portion name cannot have line breaks or other control characters.",
    );
  });

  it("needs what the page showed for every portion: a page that does not send it is out of date", () => {
    const { expected, ...without } = settings.portions[0];
    expect(problem(settingsBody, { portions: [settings.portions[0], { ...without, id: "p2" }] })).toBe(
      "portions.1.expected: This page is out of date. Tap another tab at the bottom of the screen and come back, then try again.",
    );
    // a problem with what was typed is said first: it can be put right on the screen
    expect(problem(settingsBody, { portions: [without, { ...settings.portions[0], id: "p2", name: "" }] })).toMatch(/^portions\.1\.name/);
    // a stored name can be one that could not be typed here
    expect(problem(settingsBody, { portions: [{ ...without, expected: { ...expected, name: `Long\n${"x".repeat(80)}` } }] })).toBeNull();
  });
});

describe("prepareBody", () => {
  it("is an empty object: Prepare my Sheet sends nothing but the request", () => {
    expect(problem(prepareBody, {})).toBeNull();
  });

  it("refuses anything else, so a request that is not the page's own is not acted on", () => {
    for (const body of [null, [], "x", 5, { extra: 1 }, { created: ["Tenants"] }]) {
      expect(problem(prepareBody, body), JSON.stringify(body)).not.toBeNull();
    }
  });
});

describe("addPortionBody", () => {
  const add = { name: "Roof room", cycleLength: 11, hikePercent: 5 };

  it("takes a name, a cycle length (or null for a count that never resets) and a hike", () => {
    expect(problem(addPortionBody, add)).toBeNull();
    expect(problem(addPortionBody, { ...add, cycleLength: null })).toBeNull();
    expect(addPortionBody.parse({ ...add, hikePercent: 7.5 }).hikePercent).toBe(7.5);
  });

  it("trims the name and takes 1 to 60 characters with no control characters, in the words of the settings", () => {
    expect(addPortionBody.parse({ ...add, name: "  Roof room " }).name).toBe("Roof room");
    expect(problem(addPortionBody, { ...add, name: "x".repeat(60) })).toBeNull();
    expect(problem(addPortionBody, { ...add, name: "" })).toBe("name: Portion name must be 1 to 60 characters.");
    expect(problem(addPortionBody, { ...add, name: "   " })).toBe("name: Portion name must be 1 to 60 characters.");
    expect(problem(addPortionBody, { ...add, name: "x".repeat(61) })).toBe("name: Portion name must be 1 to 60 characters.");
    expect(problem(addPortionBody, { ...add, name: "Roof\nroom" })).toBe(
      "name: Portion name cannot have line breaks or other control characters.",
    );
  });

  it("needs all three, and a number where a number belongs (the service checks the range)", () => {
    expect(problem(addPortionBody, { name: "Roof room", hikePercent: 5 })).toMatch(/^cycleLength: /);
    expect(problem(addPortionBody, { name: "Roof room", cycleLength: 11 })).toMatch(/^hikePercent: /);
    expect(problem(addPortionBody, { cycleLength: 11, hikePercent: 5 })).toMatch(/^name: /);
    expect(problem(addPortionBody, { ...add, cycleLength: "11" })).toMatch(/^cycleLength: /);
    expect(problem(addPortionBody, { ...add, hikePercent: "5" })).toMatch(/^hikePercent: /);
    expect(problem(addPortionBody, null)).not.toBeNull();
    expect(problem(addPortionBody, [])).not.toBeNull();
  });

  it("does not pass on a field it does not know (an id is the service's to choose)", () => {
    expect(addPortionBody.parse({ ...add, id: "p9", portions: [] })).toEqual(add);
  });
});

describe("portionActiveBody", () => {
  it("takes the id of a portion and whether it is on", () => {
    expect(problem(portionActiveBody, { id: "p2", active: false })).toBeNull();
    expect(problem(portionActiveBody, { id: "p2", active: true })).toBeNull();
    expect(problem(portionActiveBody, { id: "x".repeat(20), active: true })).toBeNull();
  });

  it("refuses an id that is empty or over 20 characters, and an on/off that is not true or false", () => {
    expect(problem(portionActiveBody, { id: "", active: true })).toMatch(/^id: /);
    expect(problem(portionActiveBody, { id: "x".repeat(21), active: true })).toMatch(/^id: /);
    expect(problem(portionActiveBody, { active: true })).toMatch(/^id: /);
    expect(problem(portionActiveBody, { id: "p2" })).toMatch(/^active: /);
    for (const active of ["no", "false", 0, 1, null]) {
      expect(problem(portionActiveBody, { id: "p2", active }), String(active)).toMatch(/^active: /);
    }
    expect(problem(portionActiveBody, null)).not.toBeNull();
  });

  it("does not pass on a date: today is the server's", () => {
    expect(portionActiveBody.parse({ id: "p2", active: false, today: "2000-01-01" })).toEqual({ id: "p2", active: false });
  });
});

describe("portionOrderBody", () => {
  it("takes the ids of the portions in the order wanted, from 1 to 20 of them", () => {
    expect(portionOrderBody.parse({ ids: ["p2", "p1"] })).toEqual({ ids: ["p2", "p1"] });
    expect(problem(portionOrderBody, { ids: ["p1"] })).toBeNull();
    const twenty = Array.from({ length: 20 }, (_, i) => `p${i + 1}`);
    expect(problem(portionOrderBody, { ids: twenty })).toBeNull();
    expect(problem(portionOrderBody, { ids: ["x".repeat(20)] })).toBeNull();
  });

  it("refuses no ids, more than 20, an id that is empty or over 20 characters, and something that is not a list", () => {
    expect(problem(portionOrderBody, { ids: [] })).toMatch(/^ids: /);
    expect(problem(portionOrderBody, { ids: Array.from({ length: 21 }, (_, i) => `p${i + 1}`) })).toMatch(/^ids: /);
    expect(problem(portionOrderBody, { ids: [""] })).toMatch(/^ids\.0: /);
    expect(problem(portionOrderBody, { ids: ["p1", "x".repeat(21)] })).toMatch(/^ids\.1: /);
    expect(problem(portionOrderBody, { ids: "p1" })).toMatch(/^ids: /);
    expect(problem(portionOrderBody, { ids: [1, 2] })).toMatch(/^ids\.0: /);
    expect(problem(portionOrderBody, {})).toMatch(/^ids: /);
    expect(problem(portionOrderBody, null)).not.toBeNull();
  });

  it("refuses the same id twice, in plain words", () => {
    expect(problem(portionOrderBody, { ids: ["p1", "p2", "p1"] })).toBe("ids: Each portion can be in the order only once.");
  });
});

describe("tenancyLogRowSchema", () => {
  const row = ["2026-11-03T09:30:00.000Z", "t-1", "p1", "Edited", "Advance", 20000, "", "owner@example.com"];

  it("takes a Tenancy Log row as the server wrote it: eight values, a known action, each value a text or an amount", () => {
    expect(problem(tenancyLogRowSchema, row)).toBeNull();
    for (const action of ["Added", "Edited", "Moved out", "Closed"]) {
      expect(problem(tenancyLogRowSchema, [...row.slice(0, 3), action, ...row.slice(4)])).toBeNull();
    }
    expect(problem(tenancyLogRowSchema, [...row.slice(0, 5), "2027-01-14", 5, row[7]])).toBeNull();
  });

  it.each([
    ["seven values", row.slice(0, 7)],
    ["nine values", [...row, "x"]],
    ["an action it does not know", [...row.slice(0, 3), "Deleted", ...row.slice(4)]],
    ["an old value that is neither text nor an amount", [...row.slice(0, 5), null, ...row.slice(6)]],
    ["a new value that is an object", [...row.slice(0, 6), { phone: "x" }, row[7]]],
    ["a saved-at that is not text", [5, ...row.slice(1)]],
    ["something that is not a row", "row"],
  ])("refuses %s", (_name, value) => {
    expect(problem(tenancyLogRowSchema, value)).not.toBeNull();
  });
});

describe("historyRetryBody", () => {
  it("takes a token of 1 to 4000 characters", () => {
    expect(problem(historyRetryBody, { token: "a" })).toBeNull();
    expect(problem(historyRetryBody, { token: "a".repeat(4000) })).toBeNull();
    expect(problem(historyRetryBody, { token: "" })).not.toBeNull();
    expect(problem(historyRetryBody, { token: "a".repeat(4001) })).not.toBeNull();
    expect(problem(historyRetryBody, { token: 5 })).not.toBeNull();
    expect(problem(historyRetryBody, {})).not.toBeNull();
  });

  it("gives back only the token, so rows sent with it are never read", () => {
    expect(historyRetryBody.parse({ token: "a.b", rows: [["x"]] })).toEqual({ token: "a.b" });
  });
});
