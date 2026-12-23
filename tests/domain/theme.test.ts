import { describe, expect, it } from "vitest";
import { adoptStoredTheme, applyThemeColor, chooseTheme, dataTheme, parseTheme, themeColorFor, themeCookie, THEMES, type ThemeEnv } from "@/lib/theme";
import { BRAND } from "@/lib/brand";

/** A page, a cookie jar and a storage that can be taken away, as small fakes. */
function fakeEnv(options: { stored?: string; storageThrows?: boolean } = {}) {
  const attrs = new Map<string, string>();
  const written: string[] = [];
  const store = new Map<string, string>(options.stored === undefined ? [] : [["rentbook-theme", options.stored]]);
  const env: ThemeEnv = {
    setRoot: (value) => (value === undefined ? attrs.delete("data-theme") : attrs.set("data-theme", value)),
    writeCookie: (text) => void written.push(text),
    storage: options.storageThrows
      ? {
          getItem: () => {
            throw new Error("blocked");
          },
          setItem: () => {
            throw new Error("blocked");
          },
        }
      : { getItem: (key) => store.get(key) ?? null, setItem: (key, value) => void store.set(key, value) },
  };
  return { env, attrs, written, store };
}

describe("parseTheme", () => {
  it("accepts the three choices and treats anything else as Auto", () => {
    expect(parseTheme("light")).toBe("light");
    expect(parseTheme("dark")).toBe("dark");
    expect(parseTheme("auto")).toBe("auto");
    expect(parseTheme(undefined)).toBe("auto");
    expect(parseTheme("<script>")).toBe("auto");
    expect(parseTheme(null)).toBe("auto");
  });
});

describe("dataTheme", () => {
  it("sets the attribute for a chosen scheme and leaves Auto without one", () => {
    expect(dataTheme("light")).toBe("light");
    expect(dataTheme("dark")).toBe("dark");
    expect(dataTheme("auto")).toBeUndefined();
  });
});

describe("themeCookie", () => {
  it("lasts a year, is sent only to this site, and is dropped for Auto", () => {
    expect(themeCookie("dark")).toBe("rentbook-theme=dark; Path=/; Max-Age=31536000; SameSite=Lax");
    expect(themeCookie("auto")).toBe("rentbook-theme=; Path=/; Max-Age=0; SameSite=Lax");
  });
});

describe("chooseTheme", () => {
  it("sets the attribute, the cookie and the storage", () => {
    const { env, attrs, written, store } = fakeEnv();
    chooseTheme(env, "dark");
    expect(attrs.get("data-theme")).toBe("dark");
    expect(written).toEqual([themeCookie("dark")]);
    expect(store.get("rentbook-theme")).toBe("dark");
  });

  it("removes the attribute for Auto", () => {
    const { env, attrs } = fakeEnv();
    chooseTheme(env, "light");
    chooseTheme(env, "auto");
    expect(attrs.has("data-theme")).toBe(false);
  });

  it("still applies the choice when the storage is blocked", () => {
    const { env, attrs, written } = fakeEnv({ storageThrows: true });
    expect(() => chooseTheme(env, "dark")).not.toThrow();
    expect(attrs.get("data-theme")).toBe("dark");
    expect(written).toHaveLength(1);
  });

  it("works with no storage at all", () => {
    const { env, attrs } = fakeEnv();
    chooseTheme({ ...env, storage: null }, "light");
    expect(attrs.get("data-theme")).toBe("light");
  });
});

describe("adoptStoredTheme", () => {
  it("applies the remembered choice when the server knew none, and says which", () => {
    const { env, attrs, written } = fakeEnv({ stored: "dark" });
    expect(adoptStoredTheme(env)).toBe("dark");
    expect(attrs.get("data-theme")).toBe("dark");
    expect(written).toEqual([themeCookie("dark")]);
  });

  it("does nothing when nothing is remembered, or the storage is blocked or holds rubbish", () => {
    for (const options of [{}, { storageThrows: true }, { stored: "purple" }]) {
      const { env, attrs, written } = fakeEnv(options);
      expect(adoptStoredTheme(env)).toBeNull();
      expect(attrs.size).toBe(0);
      expect(written).toEqual([]);
    }
  });
});

describe("the browser bar colour", () => {
  const LIGHT = "(prefers-color-scheme: light)";
  const DARK = "(prefers-color-scheme: dark)";
  const { accent, backgroundDark } = BRAND.colors;

  it("follows the phone in Auto, and the chosen Appearance in Light and Dark, always as one tag for each scheme", () => {
    expect(themeColorFor("auto")).toEqual([{ media: LIGHT, color: accent }, { media: DARK, color: backgroundDark }]);
    expect(themeColorFor("light")).toEqual([{ media: LIGHT, color: accent }, { media: DARK, color: accent }]);
    expect(themeColorFor("dark")).toEqual([{ media: LIGHT, color: backgroundDark }, { media: DARK, color: backgroundDark }]);
  });

  it("is, after any choice on the page, what the server would draw for it, whatever choice the page was drawn with", () => {
    for (const drawn of THEMES) {
      // The tags as the server drew them, with the browser's own rule for `media`.
      const metas = themeColorFor(drawn).map(({ media, color }) => ({ content: color, media, getAttribute: (name: string) => (name === "media" ? media : null) }));
      for (const chosen of [...THEMES, ...[...THEMES].reverse()]) {
        applyThemeColor(metas, chosen);
        expect(metas.map((meta) => ({ media: meta.media, color: meta.content })), `${drawn}, then ${chosen}`).toEqual(themeColorFor(chosen));
      }
    }
  });
});

describe("the cookie over https", () => {
  it("is Secure only when the page is served over https", () => {
    expect(themeCookie("dark", true)).toBe("rentbook-theme=dark; Path=/; Max-Age=31536000; SameSite=Lax; Secure");
    expect(themeCookie("auto", true)).toBe("rentbook-theme=; Path=/; Max-Age=0; SameSite=Lax; Secure");
    expect(themeCookie("dark", false)).toBe(themeCookie("dark"));
  });

  it("is written Secure by chooseTheme when the browser says it is on https", () => {
    const written: string[] = [];
    chooseTheme({ setRoot: () => {}, writeCookie: (t) => written.push(t), storage: null, secure: true }, "light");
    expect(written[0]).toMatch(/; Secure$/);
  });
});
