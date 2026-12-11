import { spawn, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, test } from "vitest";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const {
  parseWindowsFastPasteOutput,
  resolveWindowsFastPasteExecutable,
} = require("../../../src/helpers/windowsPasteTarget");

/** 32-bit FNV-1a over UTF-16 code units, the helper's own checksum. */
function fnv1a(text: string): number {
  let hash = 2166136261;
  for (let index = 0; index < text.length; index++) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 16777619) >>> 0;
  }
  return hash;
}

const helperPath = process.platform === "win32" ? resolveWindowsFastPasteExecutable() : null;
// These open the real clipboard, which collides with the copy and paste of
// whoever is at the PC, so they run only when asked, in a quiet slot.
const touchesRealClipboard = process.env.PT_CLIPBOARD_READY_CHECK === "1";
const helperSource = readFileSync(
  path.resolve(process.cwd(), "resources", "windows-fast-paste.cs"),
  "utf8"
);

describe("windows-fast-paste source contract", () => {
  test("requires the same focused automation element before confirming insertion", () => {
    expect(helperSource).toContain("focused.GetRuntimeId()");
    expect(helperSource).toContain("SameRuntimeId(textBefore.RuntimeId, textAfter.RuntimeId)");
  });

  // Chromium exposes ValuePattern on a Document element and answers it with the
  // document URL, which never changes when text is pasted. Reading that instead
  // of the text made every paste into a contenteditable composer (Claude
  // Desktop, Slack, Notion) report as unconfirmed.
  // Separating the two lets the app stay quiet about a paste it could not see,
  // instead of telling the user it failed.
  test("separates a field it watched from one it could not read", () => {
    expect(helperSource).toContain('EvidenceAbsent = "absent"');
    expect(helperSource).toContain('EvidenceNone = "none"');
    expect(helperSource).toContain("return watchedTheSameField ? EvidenceAbsent : EvidenceNone;");
  });

  // The binary tests below skip on CI, which never compiles the helper, so
  // this is CI's only check that an empty stdin falls back to the clipboard.
  test("falls back to the clipboard when stdin brings no text", () => {
    expect(helperSource).toContain("if (!string.IsNullOrEmpty(fromStdin))");
    expect(helperSource).toContain("return ReadClipboardWithDeadline(ReadClipboardText);");
  });

  test("never waits more than 100 ms for the app's floor", () => {
    expect(helperSource).toContain('ReadIntArgument(args, "--min-delay-ms", 0, 100)');
  });

  test("reads the focused text through TextPattern before ValuePattern", () => {
    const textPatternAt = helperSource.indexOf("TryGetCurrentPattern(TextPattern.Pattern");
    const valuePatternAt = helperSource.indexOf("TryGetCurrentPattern(ValuePattern.Pattern");

    expect(textPatternAt).toBeGreaterThan(-1);
    expect(valuePatternAt).toBeGreaterThan(-1);
    expect(textPatternAt).toBeLessThan(valuePatternAt);
  });
});

// Exercises the compiled helper itself, which unit tests of the JS wrapper
// cannot cover. --detect-only reports the target without sending any keystroke,
// so this is safe to run alongside other tests. Skipped where the binary has not
// been built (non-Windows machines and CI runners that skip compile:native).
describe.runIf(helperPath)("windows-fast-paste.exe", () => {
  test("reports a parseable target without pasting", () => {
    const result = spawnSync(helperPath as string, ["--detect-only"], {
      encoding: "utf8",
      timeout: 5000,
      windowsHide: true,
    });

    expect(result.status).toBe(0);

    const parsed = parseWindowsFastPasteOutput(result.stdout);
    expect(parsed.pasted).toBe(false);
    expect(parsed.dispatched).toBe(false);
    expect(typeof parsed.isTerminal).toBe("boolean");
    expect(typeof parsed.windowClass).toBe("string");
  });

  // The app sends the text over stdin so the helper need not read the
  // clipboard back. A wrong decode would still paste (Ctrl+V reads the
  // clipboard) but would compare the wrong text, so every paste would read as
  // missing. --detect-only reports the length and a checksum, never the text.
  test("decodes the text on stdin as UTF-8, exactly", () => {
    const text = "Hej æøå ÆØÅ\r\nnæste linje\n– “citat” 🎙️ slut";
    const result = spawnSync(helperPath as string, ["--detect-only", "--text-stdin"], {
      input: Buffer.from(text, "utf8"),
      encoding: "utf8",
      timeout: 5000,
      windowsHide: true,
    });
    const checksum = fnv1a(text);

    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout.trim())).toEqual({
      textSource: "stdin",
      textLength: text.length,
      textChecksum: checksum,
    });
  });

  // The way clipboard.js does it: an async spawn, then one end() with the
  // whole buffer right away, with an error handler on the pipe.
  test("reads the whole text through an async pipe closed with end()", async () => {
    const text = "Diktat med æøå og 🎙️ ".repeat(400);
    const child = spawn(helperPath as string, ["--detect-only", "--text-stdin"], {
      windowsHide: true,
    });
    child.stdin.on("error", () => {});
    child.stdin.end(Buffer.from(text, "utf8"));
    let stdout = "";
    child.stdout.on("data", (data) => (stdout += data.toString()));
    const code = await new Promise((resolve) => child.on("close", resolve));

    expect(code).toBe(0);
    expect(JSON.parse(stdout.trim())).toMatchObject({
      textSource: "stdin",
      textLength: text.length,
      textChecksum: fnv1a(text),
    });
  });

  // Nothing on stdin must never leave the helper with no text to look for:
  // then it reads the clipboard as an old helper did. Only the source and a
  // length come back, never the clipboard's content.
  // Both read the real clipboard: PT_CLIPBOARD_READY_CHECK=1 runs them.
  test.runIf(touchesRealClipboard)("reads the clipboard when stdin is empty", () => {
    const result = spawnSync(helperPath as string, ["--detect-only", "--text-stdin"], {
      input: "",
      encoding: "utf8",
      timeout: 5000,
      windowsHide: true,
    });
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout.trim()).textSource).toBe("clipboard");
  });

  test.runIf(touchesRealClipboard)(
    "reads the clipboard when stdin gives nothing within its deadline",
    async () => {
      const child = spawn(helperPath as string, ["--detect-only", "--text-stdin"], {
        windowsHide: true,
      });
      child.stdin.on("error", () => {});
      let stdout = "";
      child.stdout.on("data", (data) => (stdout += data.toString()));
      const startedAt = Date.now();
      const code = await new Promise((resolve) => child.on("close", resolve));
      child.stdin.destroy();

      expect(code).toBe(0);
      expect(JSON.parse(stdout.trim()).textSource).toBe("clipboard");
      expect(Date.now() - startedAt).toBeLessThan(3000);
    }
  );

  test("never reports the window title", () => {
    const result = spawnSync(helperPath as string, ["--detect-only"], {
      encoding: "utf8",
      timeout: 5000,
      windowsHide: true,
    });

    expect(Object.keys(JSON.parse(result.stdout.trim())).sort()).toEqual([
      "chord",
      "clipboardBusyMs",
      "dispatched",
      "enterSent",
      "evidence",
      "heldModifierCount",
      "isTerminal",
      "pasted",
      "processName",
      "sendEnter",
      "targetChanged",
      "windowClass",
    ]);
  });
});
