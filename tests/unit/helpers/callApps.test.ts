import { describe, expect, it, vi } from "vitest";

const { callApps, listCallApps } = require("../../../src/helpers/callApps");

const app = (name: string, changes: object = {}) => ({
  pid: name.length,
  name,
  title: "",
  onMic: false,
  playing: false,
  ...changes,
});
const inCall = { onMic: true, playing: true };
const labels = (running: object[]) => callApps(running).map(({ label }: any) => label);

describe("the apps a call can be in", () => {
  it("puts the app the user is in a call with first", () => {
    expect(
      labels([
        app("Spotify", { title: "Spotify", playing: true }),
        app("slack"),
        app("chrome", { title: "Google Chrome", ...inCall }),
        app("ms-teams", { title: "Teams (work)", onMic: true }),
      ])
    ).toEqual(["Microsoft Teams", "Google Chrome", "Slack", "Spotify"]);
  });

  it("marks where a call is likely, so music is never the app it starts on", () => {
    const likely = (running: object) => callApps([running])[0].likely;
    expect(likely(app("Discord"))).toBe(true);
    expect(likely(app("firefox", inCall))).toBe(true);
    expect(likely(app("some-new-meeting-app", inCall))).toBe(true);
    expect(likely(app("Spotify", { playing: true }))).toBe(false);
    expect(likely(app("recorder", { onMic: true }))).toBe(false);
  });

  it("leaves out apps that are quiet, and tools that hold the microphone all day", () => {
    expect(
      callApps([app("chrome"), app("NVIDIA Broadcast", inCall), app("svchost", inCall)])
    ).toEqual([]);
  });

  it("keeps the names its sound comes under, to see when it lets go of the microphone", () => {
    const [teams] = callApps([app("ms-teams", { processes: ["ms-teams_modulehost"], ...inCall })]);
    expect(teams.processes).toEqual(["ms-teams", "ms-teams_modulehost"]);
  });

  it("knows a browser, which plays every tab as one app", () => {
    const [chrome, discord] = callApps([app("chrome", inCall), app("Discord")]);
    expect(chrome).toMatchObject({ browser: true, id: null });
    expect(discord).toMatchObject({ browser: false, id: "discord", label: "Discord" });
  });

  it("names an app by its process when its file has no name, and keeps names short", () => {
    expect(labels([app("odd-app", inCall)])).toEqual(["odd-app"]);
    expect(labels([app("odd-app", { title: "x".repeat(300), ...inCall })])[0]).toHaveLength(40);
  });
});

describe("asking Windows for them", () => {
  const listed = (answer: (done: (error: Error | null, out?: string) => void) => void) => {
    const run = vi.fn((_exe, _args, _options, done) => answer(done));
    return { run, apps: listCallApps({ run, resolveExecutable: () => "app-audio.exe" }) };
  };

  it("leaves PrivateTranscribe itself out", async () => {
    const { run, apps } = listed((done) => done(null, JSON.stringify([app("Discord")])));
    await expect(apps).resolves.toHaveLength(1);
    expect(run.mock.calls[0].slice(0, 2)).toEqual([
      "app-audio.exe",
      ["--list", `--ignore=${process.pid}`],
    ]);
  });

  it("answers with no apps when the helper is missing, fails or writes nonsense", async () => {
    await expect(listCallApps({ resolveExecutable: () => null })).resolves.toEqual([]);
    await expect(listed((done) => done(new Error("gone"))).apps).resolves.toEqual([]);
    await expect(listed((done) => done(null, "{")).apps).resolves.toEqual([]);
  });
});
