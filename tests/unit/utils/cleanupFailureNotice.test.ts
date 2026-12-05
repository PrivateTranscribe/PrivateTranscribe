import { describe, expect, it } from "vitest";
import {
  classifyCleanupFailure,
  getCleanupFailureNotice,
} from "../../../src/utils/cleanupFailureNotice";

describe("classifyCleanupFailure", () => {
  it.each([
    [Object.assign(new Error("Unauthorized"), { status: 401 }), "auth"],
    [new Error("Anthropic API error: invalid x-api-key"), "auth"],
    [new Error("Anthropic API key not configured"), "not_set_up"],
    [Object.assign(new Error("Slow down"), { status: 429 }), "rate_limit"],
    [new Error("You exceeded your current quota"), "rate_limit"],
    [new Error("AI cleanup timed out after 21000 ms"), "timeout"],
    [new TypeError("Failed to fetch"), "network"],
    [new Error("getaddrinfo ENOTFOUND api.openai.com"), "network"],
    [new Error("Gemini returned empty response"), "other"],
  ])("files %s as %s", (error, kind) => {
    expect(classifyCleanupFailure(error)).toBe(kind);
  });

  it("files a cancelled cleanup as nothing to tell", () => {
    expect(classifyCleanupFailure(new Error("AI cleanup cancelled"))).toBeNull();
    expect(classifyCleanupFailure(new Error("Already processing a request"))).toBeNull();
    expect(
      classifyCleanupFailure(Object.assign(new Error("x"), { name: "AbortError" }))
    ).toBeNull();
  });
});

describe("getCleanupFailureNotice", () => {
  it("names the provider and what to do", () => {
    expect(getCleanupFailureNotice("not_set_up", "groq").description).toBe(
      "Groq has no API key. Add one in AI Enhancement."
    );
    expect(getCleanupFailureNotice("not_set_up", "local").description).toBe(
      "The local AI model is not ready. Download it in AI Enhancement."
    );
    expect(getCleanupFailureNotice("network", "custom").description).toBe(
      "Could not reach your custom endpoint. Check your connection."
    );
  });

  // Claude Code has no API key in the app: it runs on the user's own login.
  // A missing CLI used to read "returned an error", and a signed-out one
  // "refused the API key. Check it in AI Enhancement", where no key exists.
  it("tells a Claude Code user to install it or sign in, never to check a key", () => {
    const missing = new Error('Claude Code was not found on this PC (looked for "claude.exe").');
    expect(classifyCleanupFailure(missing)).toBe("not_set_up");
    expect(getCleanupFailureNotice("not_set_up", "claude-code").description).toBe(
      "Claude Code was not found on this PC. Set it up in AI Enhancement."
    );

    expect(classifyCleanupFailure(new Error("Not logged in · Please run /login"))).toBe("auth");
    // These three are the strings Claude Code 2.1.332 carries for a missing or lapsed login.
    expect(
      classifyCleanupFailure(new Error("Session expired. Please run /login to sign in again."))
    ).toBe("auth");
    expect(
      classifyCleanupFailure(new Error("Authentication required · Sign in again to continue."))
    ).toBe("auth");
    expect(getCleanupFailureNotice("auth", "claude-code").description).toBe(
      "Claude Code is not signed in. Run claude in a terminal and sign in."
    );
  });

  // The limit messages Claude Code 2.1.337 carries: its own list of limit
  // prefixes, plus the line it composes as "You've hit your <limit> · resets <time>".
  it.each([
    "You've hit your session limit · resets 3pm",
    "You've hit your weekly limit · resets Dec 9, 10am",
    "You've reached your Fable limit",
    "You're out of usage credits",
    "Your org is out of usage · add funds to continue",
    "Your org is out of usage · contact your admin",
    "Your seat type doesn't include usage credits",
    "Your seat type doesn't include extra usage",
    "Your usage allocation has been disabled by your admin",
    "Your group's usage limit is set to $0",
    "Fable 5 requires usage credits",
    "You're out of extra usage",
    "Usage limit reached",
    "You've hit your monthly spend limit.",
    "Credit balance too low · Add funds: https://console.anthropic.com",
  ])("files Claude Code's limit message %s as a rate limit", (message) => {
    expect(classifyCleanupFailure(new Error(message))).toBe("rate_limit");
  });

  it("tells a Claude Code user its account hit a usage limit", () => {
    expect(getCleanupFailureNotice("rate_limit", "claude-code").description).toBe(
      "Claude Code hit a usage limit on your Claude account. The debug log has its exact message."
    );
  });
});
