import { describe, expect, it } from "vitest";
import nextConfig from "../../next.config";

// Without experimental.useOffline a page load or navigation with no connection falls back to a full browser navigation and the app
// is replaced by the browser's own error page. The no-connection journey of the end-to-end run (npm run e2e, scripts/e2e) is what
// shows it in a browser; this keeps the option from being dropped by an edit of the config.
describe("next.config.ts", () => {
  it("keeps the experimental offline option on", () => {
    expect(nextConfig.experimental?.useOffline).toBe(true);
  });
});
