import { createElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import pkg from "../../package.json";
import { BRAND } from "@/lib/brand";
import { buttonClasses, pillClasses } from "@/lib/ui-classes";
import { smallTargets, unpressedTargets } from "../support/tap-targets";

// The More screen: who is signed in, the owner's way to the portion settings, Set up and Diagnostics, Sign out, and the version.

const mocks = vi.hoisted(() => ({
  theme: undefined as string | undefined,
  getViewer: vi.fn(),
  signOut: vi.fn(),
  redirect: vi.fn((to: string) => {
    throw new Error(`redirect:${to}`);
  }),
}));

vi.mock("next/headers", () => ({
  cookies: async () => ({ get: (name: string) => (name === "rentbook-theme" && mocks.theme !== undefined ? { name, value: mocks.theme } : undefined) }),
}));
vi.mock("next/navigation", () => ({ redirect: mocks.redirect }));
vi.mock("@/auth", () => ({ signOut: mocks.signOut }));
vi.mock("@/lib/server/auth-guard", () => ({ getViewer: mocks.getViewer }));

import MorePage from "@/app/more/page";

async function render(searchParams: Record<string, string | string[] | undefined> = {}): Promise<string> {
  const page = (await MorePage({ searchParams: Promise.resolve(searchParams) })) as ReactElement;
  return renderToStaticMarkup(createElement(() => page));
}

/** The text a person reads, without the markup. */
const visibleText = (html: string) =>
  html
    .replace(/<svg[\s\S]*?<\/svg>/g, " ")
    .replace(/<script[\s\S]*?<\/script>/g, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&#x27;/g, "'")
    .replace(/\s+/g, " ")
    .trim();

const asOwner = () => mocks.getViewer.mockResolvedValue({ email: "owner@example.com", isOwner: true });
const asMember = () => mocks.getViewer.mockResolvedValue({ email: "member@example.com", isOwner: false });

beforeEach(() => {
  vi.clearAllMocks();
  mocks.theme = undefined;
  asMember();
});

describe("the Open Google Sheet link", () => {
  const SHEET = "1AbCdEfGhIjKlMnOpQrStUvWxYz0123456789";
  let saved: string | undefined;
  beforeEach(() => {
    saved = process.env.SHEET_ID;
    process.env.SHEET_ID = SHEET;
  });
  afterEach(() => {
    if (saved === undefined) delete process.env.SHEET_ID;
    else process.env.SHEET_ID = saved;
  });

  it("shows the owner a real link to the Sheet, in a new tab, 48 px high at least", async () => {
    asOwner();
    const html = await render();
    const link = html.match(/<a [^>]*>(?:(?!<\/a>)[\s\S])*Open Google Sheet[\s\S]*?<\/a>/)?.[0] ?? "";
    expect(link).toContain(`href="https://docs.google.com/spreadsheets/d/${SHEET}/edit"`);
    expect(link).toContain('target="_blank"');
    expect(link).toContain('rel="noopener noreferrer"');
    expect(link).toContain("min-h-12");
    expect(smallTargets(html)).toEqual([]);
    expect(unpressedTargets(html)).toEqual([]);
  });

  it("shows a member neither the link nor the Sheet's id", async () => {
    asMember();
    const html = await render();
    expect(html).not.toContain("Open Google Sheet");
    expect(html).not.toContain(SHEET);
    expect(html).not.toContain("docs.google.com");
  });

  it("shows the owner no link when SHEET_ID is not a valid id", async () => {
    asOwner();
    for (const bad of ["", "  ", "short", `https://docs.google.com/spreadsheets/d/${SHEET}/edit`, `${SHEET}"onmouseover="x`, "has space in it 123456"]) {
      process.env.SHEET_ID = bad;
      const html = await render();
      expect(html, bad).not.toContain("Open Google Sheet");
      expect(html, bad).not.toContain("docs.google.com");
    }
    delete process.env.SHEET_ID;
    expect(await render()).not.toContain("Open Google Sheet");
  });
});

describe("the More page", () => {
  it("sends a person who is not signed in to the sign-in page", async () => {
    mocks.getViewer.mockResolvedValue(null);
    await expect(render()).rejects.toThrow("redirect:/signin");
  });

  it("is titled More, with no arrow back, because it is a tab", async () => {
    const html = await render();
    expect(html).toContain('<h1 class="min-w-0 break-words font-display text-xl font-bold leading-tight">More</h1>');
    expect(html).not.toContain("aria-label=\"Back");
    expect(html.match(/<h1/g)).toHaveLength(1);
  });

  it("says who is signed in, with an Owner pill for the owner", async () => {
    asOwner();
    const html = await render();
    expect(visibleText(html)).toContain("Signed in as owner@example.com");
    expect(html).toContain(`<span class="${pillClasses("success")}">Owner</span>`);
    expect(html).not.toContain(">Member<");
  });

  it("says who is signed in, with a Member pill for anyone else on the list", async () => {
    const html = await render();
    expect(visibleText(html)).toContain("Signed in as member@example.com");
    expect(html).toContain(`<span class="${pillClasses("neutral")}">Member</span>`);
    expect(html).not.toContain(">Owner<");
  });

  describe("the Rent group, for every viewer", () => {
    const ROWS = [
      ["Overdue rent", "/overdue", "Who owes what, most first"],
      ["Year at a glance", "/year", "Each portion, month by month"],
      ["Agreements and hikes", "/alerts", "Agreements ending and rent going up"],
    ] as const;

    it.each(ROWS)("shows %s with what it is for, as a 44 px link that carries the month", async (title, path, hint) => {
      for (const as of [asMember, asOwner]) {
        as();
        const html = await render({ month: "2026-10" });
        const link = new RegExp(`<a [^>]*href="${path}\\?month=2026-10"[^>]*>[\\s\\S]*?</a>`).exec(html)?.[0] ?? "";
        expect(link).toContain(`>${title}<`);
        expect(link).toContain(hint);
        expect(link).toMatch(/class="[^"]*\bmin-h-1[12]\b/);
        expect(link).toMatch(/class="[^"]*\bpress\b/);
      }
    });

    it("links without a month when there is none, or it is not one", async () => {
      for (const [, path] of ROWS) {
        expect(await render()).toContain(`href="${path}"`);
        expect(await render({ month: "garbage" })).toContain(`href="${path}"`);
      }
    });

    it("sits under a Rent heading, after who is signed in and before Sign out, with the three rows in order", async () => {
      for (const as of [asMember, asOwner]) {
        as();
        const html = await render();
        const at = (text: string) => html.indexOf(text);
        expect(html).toMatch(/<h2 [^>]*>Rent<\/h2>/);
        expect(at(">Rent<")).toBeGreaterThan(at("Signed in as"));
        expect(at("Overdue rent")).toBeGreaterThan(at(">Rent<"));
        expect(at("Year at a glance")).toBeGreaterThan(at("Overdue rent"));
        expect(at("Agreements and hikes")).toBeGreaterThan(at("Year at a glance"));
        expect(at("Sign out")).toBeGreaterThan(at("Agreements and hikes"));
      }
    });

    it("keeps the owner's own rows after it", async () => {
      asOwner();
      const html = await render();
      expect(html.indexOf("Portion settings")).toBeGreaterThan(html.indexOf("Agreements and hikes"));
    });

    it("has no 44 px miss: every link and button on the page is tall enough, and answers a press", async () => {
      for (const as of [asMember, asOwner]) {
        as();
        const html = await render({ month: "2026-10" });
        expect(smallTargets(html)).toEqual([]);
        expect(unpressedTargets(html)).toEqual([]);
      }
    });
  });

  it("lets the owner open the portion settings, with what is in them, and carries the month", async () => {
    asOwner();
    const html = await render({ month: "2026-10" });
    const link = /<a [^>]*href="\/settings\?month=2026-10"[^>]*>[\s\S]*?<\/a>/.exec(html)?.[0] ?? "";
    expect(link).toContain("Portion settings");
    expect(link).toContain("Cycles, hikes, and adding or switching off portions");
    expect(link).not.toContain("Cycle length");
    expect(link).toMatch(/class="[^"]*\bmin-h-1[12]\b/);
  });

  it("links to the portion settings without a month when there is none", async () => {
    asOwner();
    expect(await render()).toContain('href="/settings"');
    expect(await render({ month: "garbage" })).toContain('href="/settings"');
  });

  it("does not show a member the portion settings", async () => {
    const html = await render({ month: "2026-10" });
    expect(html).not.toContain("Portion settings");
    expect(html).not.toContain("/settings");
  });

  it.each([
    ["Set up", "/setup", "Check each part of the connection to your Sheet"],
    ["Diagnostics", "/diagnostics", "How the app and your Sheet are doing"],
  ])("lets the owner open %s, with what it is for, and carries the month", async (title, path, hint) => {
    asOwner();
    const html = await render({ month: "2026-10" });
    const link = new RegExp(`<a [^>]*href="${path}\\?month=2026-10"[^>]*>[\\s\\S]*?</a>`).exec(html)?.[0] ?? "";
    expect(link).toContain(`>${title}<`);
    expect(link).toContain(hint);
    expect(link).toMatch(/class="[^"]*\bmin-h-1[12]\b/);
    expect(link).toMatch(/class="[^"]*\bpress\b/);
    expect(await render()).toContain(`href="${path}"`);
    expect(await render({ month: "garbage" })).toContain(`href="${path}"`);
  });

  it("puts the owner's rows in order: Portion settings, Set up, Diagnostics, then Sign out", async () => {
    asOwner();
    const html = await render();
    const at = (text: string) => html.indexOf(text);
    expect(at("Portion settings")).toBeGreaterThan(at("Signed in as"));
    expect(at("Set up")).toBeGreaterThan(at("Portion settings"));
    expect(at("Diagnostics")).toBeGreaterThan(at("Set up"));
    expect(at("Sign out")).toBeGreaterThan(at("Diagnostics"));
  });

  it("does not show a member Set up or Diagnostics, or a link to either", async () => {
    const html = await render({ month: "2026-10" });
    for (const text of ["Set up", "Diagnostics", "/setup", "/diagnostics", "Check each part", "How the app and your Sheet"]) {
      expect(html, text).not.toContain(text);
    }
  });

  it("has a Sign out button that says what it is doing while it works", async () => {
    const html = await render();
    expect(html).toMatch(/<button type="submit" class="[^"]*\bborder-control\b[^"]*"[^>]*>Sign out<\/button>/);
    expect(html).toContain(`class="${buttonClasses("secondary", "lg")} w-full">Sign out</button>`);
    expect(html).not.toContain("Signing out…");
  });

  it("ends with the brand mark, the name and the version", async () => {
    const html = await render();
    const text = visibleText(html);
    expect(text).toContain(`${BRAND.name} · Version ${pkg.version}`);
    expect(html).toMatch(/<svg [^>]*aria-hidden="true"/);
    expect(html.indexOf(`Version ${pkg.version}`)).toBeGreaterThan(html.indexOf("Sign out"));
  });

  it("makes room for the tab bar", async () => {
    expect(await render()).toMatch(/^<main class="[^"]*\bpb-tabbar\b/);
  });
});

describe("the redesigned More screen", () => {
  it("groups the rent screens in one card, with an icon tile in each row and an arrow", async () => {
    const html = await render();
    const group = /<section aria-labelledby="rent-heading">[\s\S]*?<\/section>/.exec(html)![0];
    expect(group).toContain("divide-y divide-line overflow-hidden rounded-card");
    expect(group.match(/<span aria-hidden="true" class="grid size-9 [^"]*rounded-control/g)).toHaveLength(3);
    expect(group.match(/<a /g)).toHaveLength(3);
  });

  it("gives the owner an Owner group with its three rows, and a member none", async () => {
    asOwner();
    const owner = await render();
    const group = /<section aria-labelledby="owner-heading">[\s\S]*?<\/section>/.exec(owner)![0];
    expect(group.match(/<a /g)).toHaveLength(3);
    asMember();
    expect(await render()).not.toContain("owner-heading");
  });

  it("has an Appearance control with Auto, Light and Dark as 44 px buttons, Auto pressed when nothing was chosen", async () => {
    const html = await render();
    const section = /<section aria-labelledby="appearance-heading">[\s\S]*?<\/section>/.exec(html)![0];
    expect(section).toContain('role="group" aria-label="Appearance"');
    expect(section.match(/<button [^>]*>(Auto|Light|Dark)<\/button>/g)).toHaveLength(3);
    expect(section).toMatch(/<button type="button" aria-pressed="true"[^>]*>Auto<\/button>/);
    expect(section).toMatch(/aria-pressed="false"[^>]*>Light<\/button>/);
    expect(smallTargets(section)).toEqual([]);
    expect(unpressedTargets(section)).toEqual([]);
  });

  it.each([
    ["dark", "Dark"],
    ["light", "Light"],
  ])("shows %s pressed when the cookie says so, and Auto for anything else", async (cookie, label) => {
    mocks.theme = cookie;
    const section = /<section aria-labelledby="appearance-heading">[\s\S]*?<\/section>/.exec(await render())![0];
    expect(section).toMatch(new RegExp(`aria-pressed="true"[^>]*>${label}</button>`));
    expect(section).toMatch(/aria-pressed="false"[^>]*>Auto<\/button>/);
    mocks.theme = "<script>";
    expect(/<section aria-labelledby="appearance-heading">[\s\S]*?<\/section>/.exec(await render())![0]).toMatch(/aria-pressed="true"[^>]*>Auto<\/button>/);
  });

  it("puts Appearance after the owner's rows and before Sign out", async () => {
    asOwner();
    const html = await render();
    expect(html.indexOf("Appearance")).toBeGreaterThan(html.indexOf("Diagnostics"));
    expect(html.indexOf("Sign out")).toBeGreaterThan(html.indexOf(">Dark<"));
  });
});
