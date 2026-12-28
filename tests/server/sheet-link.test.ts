import { describe, expect, it } from "vitest";
import { sheetUrl } from "@/lib/sheet-link";

describe("sheetUrl", () => {
  it("builds the address that opens the Sheet from a valid id, trimmed", () => {
    const id = "1AbCdEfGhIjKlMnOpQrStUvWxYz0123456789";
    expect(sheetUrl(id)).toBe(`https://docs.google.com/spreadsheets/d/${id}/edit`);
    expect(sheetUrl(`  ${id}\n`)).toBe(`https://docs.google.com/spreadsheets/d/${id}/edit`);
    expect(sheetUrl("a-b_c-0123456789")).toBe("https://docs.google.com/spreadsheets/d/a-b_c-0123456789/edit");
  });

  it("is null, so there is no link, for anything that is not a plain id", () => {
    for (const bad of [
      undefined,
      null,
      "",
      "   ",
      "short",
      "https://docs.google.com/spreadsheets/d/1AbCdEfGhIjKlMnOpQrStUvWxYz0123456789/edit",
      "1AbCdEfGhIjKlMnOpQrStUvWxYz/0123456789",
      "1AbCdEfGhIjKlMnOpQ:rStUv",
      "1AbCdEfGhIjKlMnOpQrStUv?x=1",
      "1AbCdEfGhIjKlMnOpQrStUv#gid=0",
      'abcdefghijklmnop"onclick="x',
      "has a space in it 123456",
      "a".repeat(101),
    ]) {
      expect(sheetUrl(bad), String(bad)).toBeNull();
    }
  });
});
