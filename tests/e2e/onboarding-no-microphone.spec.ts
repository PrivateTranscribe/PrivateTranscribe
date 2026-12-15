import fs from "fs";
import path from "path";
import { expect, test, type Page } from "./fixtures/electron-app";

/**
 * A clean Windows 11 PC with no audio input stopped setup at Permissions: Allow
 * failed to open a microphone, Next stayed disabled, and a dialog titled
 * "Microphone Permission Required" sent the user to the privacy page, which
 * cannot add a device. Only reopening the app got past it, and then the card
 * claimed "Granted".
 *
 * The step now waits for Allow alone and shows what the microphone did. Every
 * test here replaces the renderer's microphone, so none opens a real one.
 */

const OUT = path.join("test-results", "e2e", "onboarding-no-microphone");
const VIEWPORT = { width: 1100, height: 820 };

type FakeMic = "none" | "present" | "blocked";

/** Make the control panel's renderer behave as a PC with the given microphone. */
async function fakeMicrophone(page: Page, initial: FakeMic) {
  await page.addInitScript((start: FakeMic) => {
    const w = window as unknown as { __fakeMic: FakeMic };
    w.__fakeMic = start;
    const md = navigator.mediaDevices;
    md.enumerateDevices = async () =>
      w.__fakeMic === "none"
        ? []
        : ([
            {
              kind: "audioinput",
              deviceId: "fake-headset",
              groupId: "fake",
              label: "Headset Microphone (Fake)",
              toJSON() {
                return this;
              },
            },
          ] as MediaDeviceInfo[]);
    md.getUserMedia = async () => {
      if (w.__fakeMic === "none") {
        throw new DOMException("Requested device not found", "NotFoundError");
      }
      if (w.__fakeMic === "blocked") {
        throw new DOMException("Permission denied", "NotAllowedError");
      }
      // A silent stream that no hardware backs.
      return new AudioContext().createMediaStreamDestination().stream;
    };
  }, initial);
}

async function openPermissionsStep(page: Page) {
  await page.evaluate(() => {
    localStorage.removeItem("onboardingCompleted");
    localStorage.setItem("onboardingCurrentStep", "3");
  });
  await page.reload({ waitUntil: "domcontentloaded" });
  await expect(page.getByRole("heading", { name: "Permissions" })).toBeVisible();
}

async function shot(page: Page, name: string) {
  fs.mkdirSync(OUT, { recursive: true });
  await page.setViewportSize(VIEWPORT);
  await page.screenshot({ path: path.join(OUT, `${name}.png`) });
}

const next = (page: Page) => page.getByRole("button", { name: "Next" });
const micCard = (page: Page) =>
  page.locator("div.group").filter({ has: page.getByRole("heading", { name: "Microphone" }) });
const dialog = (page: Page) => page.getByRole("alertdialog").or(page.getByRole("dialog"));

test.use({ completeOnboarding: false });

test("a PC with no microphone finishes setup, told what dictation needs", async ({
  controlPanel,
}) => {
  await fakeMicrophone(controlPanel, "none");
  await openPermissionsStep(controlPanel);

  // Allow is still what the step asks for.
  await expect(next(controlPanel)).toBeDisabled();

  await controlPanel
    .getByTestId("onboarding-mic-card")
    .getByRole("button", { name: "Allow" })
    .click();

  const warning = controlPanel.getByText("No microphone found.", { exact: false });
  await expect(warning).toContainText("Dictation needs one; transcribing files works without.");
  await expect(next(controlPanel)).toBeEnabled();
  // A missing device is a state of the PC, not a permission problem.
  await expect(dialog(controlPanel)).toHaveCount(0);
  await expect(micCard(controlPanel)).not.toContainText("Granted");
  await expect(micCard(controlPanel)).toContainText("Allowed");
  await expect(micCard(controlPanel).getByRole("button", { name: "Try again" })).toBeVisible();
  await expect(controlPanel.getByRole("button", { name: "Privacy", exact: true })).toHaveCount(0);
  await shot(controlPanel, "1-no-microphone");

  // Reopening reads the saved Allow; it must not turn into "Granted".
  await controlPanel.reload({ waitUntil: "domcontentloaded" });
  await expect(controlPanel.getByRole("heading", { name: "Permissions" })).toBeVisible();
  await expect(warning).toBeVisible();
  await expect(micCard(controlPanel)).not.toContainText("Granted");
  await expect(next(controlPanel)).toBeEnabled();

  // And on to the end: no later step needs a microphone either.
  await next(controlPanel).click();
  await expect(controlPanel.getByRole("heading", { name: "Start Dictation" })).toBeVisible();
  await expect(next(controlPanel)).toBeEnabled({ timeout: 15000 });
  await next(controlPanel).click();
  await expect(controlPanel.getByRole("heading", { name: "You're all set!" })).toBeVisible();
  await controlPanel.getByRole("button", { name: "Start Dictating" }).click();
  await expect
    .poll(() => controlPanel.evaluate(() => localStorage.getItem("onboardingCompleted")))
    .toBe("true");
});

test("a headset plugged in after Allow is picked up without another press", async ({
  controlPanel,
}) => {
  await fakeMicrophone(controlPanel, "none");
  await openPermissionsStep(controlPanel);
  await controlPanel
    .getByTestId("onboarding-mic-card")
    .getByRole("button", { name: "Allow" })
    .click();
  await expect(controlPanel.getByText("No microphone found.", { exact: false })).toBeVisible();

  await controlPanel.evaluate(() => {
    (window as unknown as { __fakeMic: string }).__fakeMic = "present";
    navigator.mediaDevices.dispatchEvent(new Event("devicechange"));
  });

  await expect(micCard(controlPanel)).toContainText("Granted");
  await expect(controlPanel.getByText("No microphone found.", { exact: false })).toHaveCount(0);
  await expect(next(controlPanel)).toBeEnabled();
  await shot(controlPanel, "2-headset-plugged-in");

  // Unplugged again, the step says so rather than keeping "Granted".
  await controlPanel.evaluate(() => {
    (window as unknown as { __fakeMic: string }).__fakeMic = "none";
    navigator.mediaDevices.dispatchEvent(new Event("devicechange"));
  });
  await expect(controlPanel.getByText("No microphone found.", { exact: false })).toBeVisible();
  await expect(micCard(controlPanel)).not.toContainText("Granted");
});

test("Windows blocking the microphone is named, and setup goes on", async ({ controlPanel }) => {
  test.skip(process.platform !== "win32", "The privacy wording is Windows'");
  await fakeMicrophone(controlPanel, "blocked");
  await openPermissionsStep(controlPanel);
  await expect(next(controlPanel)).toBeDisabled();

  await controlPanel
    .getByTestId("onboarding-mic-card")
    .getByRole("button", { name: "Allow" })
    .click();

  await expect(dialog(controlPanel).first()).toContainText("Microphone blocked");
  await expect(dialog(controlPanel).first()).toContainText(
    "Windows is blocking the microphone for desktop apps"
  );
  await controlPanel.keyboard.press("Escape");
  await expect(dialog(controlPanel)).toHaveCount(0);

  await expect(
    controlPanel.getByText("Windows is blocking the microphone", { exact: false })
  ).toBeVisible();
  await expect(controlPanel.getByRole("button", { name: "Privacy", exact: true })).toBeVisible();
  await expect(micCard(controlPanel)).not.toContainText("Granted");
  await expect(micCard(controlPanel).getByRole("button", { name: "Try again" })).toBeVisible();
  await expect(next(controlPanel)).toBeEnabled();
  await shot(controlPanel, "3-windows-blocks");

  // Reopened, setup tries the microphone again: the line shows, with no
  // dialog the user did not ask for, and Next stays on.
  await controlPanel.reload({ waitUntil: "domcontentloaded" });
  await expect(controlPanel.getByRole("heading", { name: "Permissions" })).toBeVisible();
  await expect(
    controlPanel.getByText("Windows is blocking the microphone", { exact: false })
  ).toBeVisible();
  await expect(dialog(controlPanel)).toHaveCount(0);
  await expect(micCard(controlPanel)).not.toContainText("Granted");
  await expect(next(controlPanel)).toBeEnabled();
});
