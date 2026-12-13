import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, test } from "./fixtures/electron-app";
import { enableBetaFeatures } from "./fixtures/tester-access";
import type { Page } from "@playwright/test";

/**
 * A new user on Windows connects Claude Code the way its own docs install it,
 * and the app has to find it. Nothing here runs Claude Code: detection only
 * checks that the binary is there, so placeholder files stand in for it.
 *
 * Each test gets its own home folder, npm prefix and PATH, so the developer's
 * real Claude Code install never decides the result.
 */

const SYSTEM_PATH = ["C:\\Windows\\System32", "C:\\Windows"].join(";");
// The npm .cmd shim and %APPDATA%\\npm are how Windows installs Claude Code.
const WINDOWS_INSTALL = "Windows only: finds Claude Code through the npm .cmd shim";

type Machine = { root: string; home: string; appData: string; npmPrefix: string };

/** Paths only; `freshMachine` creates them, so a worker that never runs the test leaves nothing behind. */
function makeMachine(name: string): Machine {
  const root = path.join(os.tmpdir(), `pt-claude-setup-${name}-${process.pid}`);
  const appData = path.join(root, "AppData", "Roaming");
  return { root, home: path.join(root, "home"), appData, npmPrefix: path.join(appData, "npm") };
}

function freshMachine(machine: Machine) {
  fs.rmSync(machine.root, { recursive: true, force: true });
  fs.mkdirSync(machine.home, { recursive: true });
  fs.mkdirSync(machine.appData, { recursive: true });
}

/**
 * What `npm install -g @anthropic-ai/claude-code` leaves on Windows (seen with
 * 2.1.332): `claude.cmd`, `claude.ps1` and a shell script in the prefix, which
 * is the folder on PATH, and the real `claude.exe` under node_modules.
 */
function npmInstallClaude(prefix: string): string {
  const pkg = path.join(prefix, "node_modules", "@anthropic-ai", "claude-code");
  fs.mkdirSync(path.join(pkg, "bin"), { recursive: true });
  fs.writeFileSync(
    path.join(pkg, "package.json"),
    JSON.stringify({ name: "@anthropic-ai/claude-code", bin: { claude: "bin/claude.exe" } })
  );
  const exe = path.join(pkg, "bin", "claude.exe");
  fs.writeFileSync(exe, "placeholder");
  fs.writeFileSync(
    path.join(prefix, "claude.cmd"),
    '@ECHO off\r\n"%dp0%\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe"   %*\r\n'
  );
  fs.writeFileSync(path.join(prefix, "claude.ps1"), "# npm shim\n");
  fs.writeFileSync(path.join(prefix, "claude"), "#!/bin/sh\n");
  return exe;
}

/** What Anthropic's native Windows installer leaves: one exe in ~/.local/bin. */
function nativeInstallClaude(home: string): string {
  const dir = path.join(home, ".local", "bin");
  fs.mkdirSync(dir, { recursive: true });
  const exe = path.join(dir, "claude.exe");
  fs.writeFileSync(exe, "placeholder");
  return exe;
}

function envFor(machine: Machine, pathValue: string): Record<string, string> {
  return {
    // Agent mode's Claude Code check stays off in other specs; this one is about it.
    PRIVATETRANSCRIBE_DIAG_DISABLE_AGENT_REWRITE: "",
    USERPROFILE: machine.home,
    HOME: machine.home,
    APPDATA: machine.appData,
    // The WinGet link lives here, so a developer's own WinGet install stays out.
    LOCALAPPDATA: path.join(machine.root, "AppData", "Local"),
    // Windows reads either spelling; set both so the developer's PATH cannot leak in.
    PATH: pathValue,
    Path: pathValue,
  };
}

const claudeStatus = (page: Page, refresh: boolean) =>
  page.evaluate((r) => window.electronAPI.agentModeRewriteStatus(r), refresh);

/** The path a new user takes: beta on, AI Enhancement on, "Enhance using" Claude Code. */
async function chooseClaudeCode(page: Page) {
  await enableBetaFeatures(page);
  await page.getByRole("button", { name: "AI Enhancement", exact: true }).click();
  await page.getByRole("button", { name: "Enable AI enhancement", exact: true }).click();
  await page.getByRole("combobox", { name: "Enhance using", exact: true }).click();
  await page.getByRole("option", { name: "Claude Code", exact: true }).click();
}

const claudeStatusLine = (page: Page) =>
  page.getByRole("status").filter({ hasText: /Claude Code/ });

test.describe("Claude Code installed with npm", () => {
  test.skip(process.platform !== "win32", WINDOWS_INSTALL);
  const machine = makeMachine("npm");
  let exe = "";
  test.beforeAll(() => {
    freshMachine(machine);
    exe = npmInstallClaude(machine.npmPrefix);
  });
  test.use({ appEnv: envFor(machine, [machine.npmPrefix, SYSTEM_PATH].join(";")) });
  test.afterAll(() => fs.rmSync(machine.root, { recursive: true, force: true }));

  test("is found through the npm shim on PATH", async ({ controlPanel: page }) => {
    await chooseClaudeCode(page);
    await expect(claudeStatusLine(page)).toContainText("Claude Code is installed");
    const status = await claudeStatus(page, false);
    expect(path.resolve(status.bin).toLowerCase()).toBe(path.resolve(exe).toLowerCase());
  });
});

test.describe("Claude Code installed natively while the app is open", () => {
  test.skip(process.platform !== "win32", WINDOWS_INSTALL);
  const machine = makeMachine("native-later");
  test.beforeAll(() => freshMachine(machine));
  test.use({ appEnv: envFor(machine, SYSTEM_PATH) });
  test.afterAll(() => fs.rmSync(machine.root, { recursive: true, force: true }));

  test("Check again finds it without a restart", async ({ controlPanel: page }) => {
    await chooseClaudeCode(page);
    await expect(claudeStatusLine(page)).toContainText("not found");
    // The not-found state says what to install and where, not only that it is missing.
    await expect(claudeStatusLine(page)).toContainText("Claude desktop app alone is not enough");
    await expect(page.getByRole("link", { name: "How to install Claude Code" })).toBeVisible();

    const exe = nativeInstallClaude(machine.home);
    await page.getByRole("button", { name: "Check again", exact: true }).click();
    await expect(claudeStatusLine(page)).toContainText("Claude Code is installed");
    const status = await claudeStatus(page, false);
    expect(path.resolve(status.bin).toLowerCase()).toBe(path.resolve(exe).toLowerCase());
  });
});

test.describe("Claude Code installed with npm while the app is open", () => {
  test.skip(process.platform !== "win32", WINDOWS_INSTALL);
  const machine = makeMachine("npm-later");
  test.beforeAll(() => freshMachine(machine));
  test.use({ appEnv: envFor(machine, SYSTEM_PATH) });
  test.afterAll(() => fs.rmSync(machine.root, { recursive: true, force: true }));

  test("Check again finds it without a restart", async ({ controlPanel: page }) => {
    await chooseClaudeCode(page);
    await expect(claudeStatusLine(page)).toContainText("not found");

    // npm's global folder is %APPDATA%\npm. The PATH entry Node's installer
    // adds for it is not in the environment of an app that was already open.
    npmInstallClaude(machine.npmPrefix);
    await page.getByRole("button", { name: "Check again", exact: true }).click();
    await expect(claudeStatusLine(page)).toContainText("Claude Code is installed");
  });
});

test("the beta notice points at coding prompt shortcuts only when they are on the page", async ({
  controlPanel: page,
}) => {
  await page.getByRole("button", { name: "AI Enhancement", exact: true }).click();
  await expect(page.getByText("Dictation enhancement is in beta", { exact: true })).toBeVisible();
  await expect(page.getByText(/Coding prompt shortcuts below/)).toHaveCount(0);
  await expect(page.locator("summary").filter({ hasText: "Agent mode" })).toHaveCount(0);
});
