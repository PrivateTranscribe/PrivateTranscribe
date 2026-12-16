// How the renderer tells the main process that a window has real content on
// it, so the window can be shown without an empty frame.
//
// Electron's own `ready-to-show` fires at the first composited frame, which for
// a React SPA is the empty <div id="root">. Two nested rAFs put the report after
// the commit that drew the first screen: the first fires before that paint, the
// second after it.
//
// On GNOME Wayland a window that is not on screen yet never runs rAF, so the
// report never came and the Control Panel never appeared (#182). Linux also
// sends it from a short timer. The caller runs after the first real screen is
// committed, so the window still opens on content. Other platforms keep the
// rAF report alone.
export const LINUX_PAINT_REPORT_FALLBACK_MS = 250;

type PaintReportEnv = {
  platform: string | undefined;
  report: () => void;
  requestFrame: (callback: () => void) => void;
  setTimer: (callback: () => void, ms: number) => void;
};

export function createPaintReporter(env: PaintReportEnv) {
  let started = false;
  let sent = false;
  const send = () => {
    if (sent) return;
    sent = true;
    env.report();
  };
  return () => {
    if (started) return;
    started = true;
    env.requestFrame(() => env.requestFrame(send));
    if (env.platform === "linux") {
      env.setTimer(send, LINUX_PAINT_REPORT_FALLBACK_MS);
    }
  };
}
