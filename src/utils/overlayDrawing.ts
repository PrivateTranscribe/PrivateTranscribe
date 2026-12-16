/**
 * What the overlay draws right now, read from the page itself.
 *
 * On GNOME Wayland the overlay window is cut to this: nothing outside it is
 * drawn, and a click there reaches the app behind (#240). It is measured rather
 * than listed, so a new sign in the overlay needs no entry anywhere.
 */

export type Rect = { x: number; y: number; width: number; height: number };
type Box = { left: number; top: number; right: number; bottom: number };

/** The slack the main process gives the button everywhere else too. */
const BUTTON_SLACK = 4;
/** The main process reads this many regions and no more (overlayHitTest.js). */
const MAX_REGIONS = 32;

const isClear = (color: string) => /^rgba\(.*,\s*0\)$|\/\s*0\)$|^transparent$/.test(color);

/** How far a computed box-shadow reaches beyond its element, on each side. */
export function shadowReach(boxShadow: string): Box {
  const reach = { left: 0, top: 0, right: 0, bottom: 0 };
  if (!boxShadow || boxShadow === "none") return reach;
  // Split between shadows, not inside a colour's brackets.
  for (const shadow of boxShadow.split(/,(?![^(]*\))/)) {
    const color = /[a-z-]+\([^)]*\)/i.exec(shadow)?.[0] ?? "";
    if (shadow.includes("inset") || isClear(color)) continue;
    const [x = 0, y = 0, blur = 0, spread = 0] = (
      shadow.replace(color, "").match(/-?[\d.]+(?=px)/g) ?? []
    ).map(Number);
    reach.left = Math.max(reach.left, blur + spread - x);
    reach.right = Math.max(reach.right, blur + spread + x);
    reach.top = Math.max(reach.top, blur + spread - y);
    reach.bottom = Math.max(reach.bottom, blur + spread + y);
  }
  return reach;
}

const paintsItself = (element: Element, style: CSSStyleDeclaration) =>
  !isClear(style.backgroundColor) ||
  style.backgroundImage !== "none" ||
  (["Top", "Right", "Bottom", "Left"] as const).some(
    (side) =>
      parseFloat(style[`border${side}Width`]) > 0 &&
      style[`border${side}Style`] !== "none" &&
      !isClear(style[`border${side}Color`])
  ) ||
  ["svg", "IMG", "CANVAS", "VIDEO"].includes(element.tagName);

/** Every node under `root` that paints or is a button, with the box it fills. */
function drawnBoxes(root: Element): Map<Node, Box> {
  const boxes = new Map<Node, Box>();

  const add = (node: Node, box: Box, clip: Box) => {
    const seen = boxes.get(node) ?? box;
    const next = {
      left: Math.max(clip.left, Math.min(seen.left, box.left)),
      top: Math.max(clip.top, Math.min(seen.top, box.top)),
      right: Math.min(clip.right, Math.max(seen.right, box.right)),
      bottom: Math.min(clip.bottom, Math.max(seen.bottom, box.bottom)),
    };
    // One pixel is text kept for screen readers only.
    if (next.right - next.left > 1 && next.bottom - next.top > 1) boxes.set(node, next);
  };

  const visit = (element: Element, clip: Box) => {
    const style = getComputedStyle(element);
    if (style.display === "none" || Number(style.opacity) === 0) return;
    const { left, top, right, bottom } = element.getBoundingClientRect();
    const visible = style.visibility === "visible";

    if (visible && element.tagName === "BUTTON") {
      const slack = BUTTON_SLACK;
      add(
        element,
        { left: left - slack, top: top - slack, right: right + slack, bottom: bottom + slack },
        clip
      );
    }
    const shadow = shadowReach(style.boxShadow);
    const reaches = Object.values(shadow).some((side) => side > 0);
    if (visible && (reaches || paintsItself(element, style))) {
      add(
        element,
        {
          left: left - Math.max(0, shadow.left),
          top: top - Math.max(0, shadow.top),
          right: right + Math.max(0, shadow.right),
          bottom: bottom + Math.max(0, shadow.bottom),
        },
        clip
      );
    }

    const cuts = style.overflowX !== "visible" || style.overflowY !== "visible";
    const inner = cuts
      ? {
          left: Math.max(clip.left, left),
          top: Math.max(clip.top, top),
          right: Math.min(clip.right, right),
          bottom: Math.min(clip.bottom, bottom),
        }
      : clip;
    if (element.tagName === "svg") return;
    for (const child of element.childNodes) {
      if (child instanceof Element) visit(child, inner);
      else if (visible && child.nodeType === Node.TEXT_NODE && child.textContent?.trim()) {
        const range = document.createRange();
        range.selectNodeContents(child);
        add(child, range.getBoundingClientRect(), inner);
      }
    }
  };

  const wholeWindow = { left: 0, top: 0, right: window.innerWidth, bottom: window.innerHeight };
  for (const child of root.children) visit(child, wholeWindow);
  return boxes;
}

const holds = (outer: Box, inner: Box) =>
  outer.left <= inner.left &&
  outer.top <= inner.top &&
  outer.right >= inner.right &&
  outer.bottom >= inner.bottom;

const around = (a: Box, b: Box): Box => ({
  left: Math.min(a.left, b.left),
  top: Math.min(a.top, b.top),
  right: Math.max(a.right, b.right),
  bottom: Math.max(a.bottom, b.bottom),
});

/** Whole pixels, rounded outwards, without the boxes another box already holds. */
export function toRegions(boxes: Iterable<Box>): Rect[] {
  const whole = [...boxes].map((box) => ({
    left: Math.floor(box.left),
    top: Math.floor(box.top),
    right: Math.ceil(box.right),
    bottom: Math.ceil(box.bottom),
  }));
  const kept = whole.filter(
    (box, i) =>
      !whole.some((other, j) => i !== j && holds(other, box) && (!holds(box, other) || j < i))
  );
  while (kept.length > MAX_REGIONS) kept.push(around(kept.pop()!, kept.pop()!));
  return kept.map(({ left, top, right, bottom }) => ({
    x: left,
    y: top,
    width: right - left,
    height: bottom - top,
  }));
}

/**
 * Something that goes away stays in the shape this long, until the screen has
 * the frame without it. Cut off sooner, its last pixels are never painted over,
 * and at 150 % a faint line of them showed around the button.
 */
export const PAINTED_AWAY_MS = 150;

const toBox = ({ x, y, width, height }: Rect): Box => ({
  left: x,
  top: y,
  right: x + width,
  bottom: y + height,
});

/** An entrance, an exit or the recording glow. A pulse that never ends is not. */
const isMoving = (animation: Animation) =>
  Number.isFinite(Number(animation.effect?.getComputedTiming().endTime ?? 0));

/** After this long a pulse has been everywhere it goes, back and forth. */
const roundOf = (animation: Animation) => {
  const { delay = 0, duration = 0 } = animation.effect?.getComputedTiming() ?? {};
  return delay + 2 * Number(duration);
};

/**
 * Call `publish` with what the overlay draws, now and after every change.
 *
 * While something moves, a surface's region only grows: it then holds the whole
 * way, and the glow does not resize the window with every word. It is exact
 * again once nothing moves, and a surface that goes away leaves as soon as the
 * screen no longer shows it.
 *
 * A pulse that never ends is watched for one round, after the page has changed
 * and settled. The regions then hold it at its largest and measuring stops.
 * Returns a function that stops it.
 */
export function followOverlayDrawing(publish: (regions: Rect[]) => void): () => void {
  let frame = 0;
  let before = new Map<Node, Box>();
  let sent = "";
  let exact: Rect[] = [];
  let held: Rect[] = [];
  let exactSince = 0;
  let leaving: ReturnType<typeof setTimeout> | null = null;
  let changed = true;
  let wasMoving = false;
  let watchedUntil = 0;

  const send = (regions: Rect[]) => {
    held = regions;
    const key = JSON.stringify(regions);
    if (key === sent) return;
    sent = key;
    publish(regions);
  };
  const letGo = () => {
    leaving = null;
    const wait = exactSince + PAINTED_AWAY_MS - performance.now();
    if (wait > 0) leaving = setTimeout(letGo, wait);
    else send(exact);
  };

  const measure = () => {
    frame = 0;
    const running = document.getAnimations().filter((a) => a.playState === "running");
    const moving = running.some(isMoving);
    const pulsing = !moving && running.length > 0;
    const afresh = changed || wasMoving;
    if (pulsing && afresh) watchedUntil = performance.now() + Math.max(...running.map(roundOf));
    changed = false;
    wasMoving = moving;

    const now = drawnBoxes(document.body);
    if (moving || (pulsing && !afresh)) {
      for (const [node, box] of now) {
        const last = before.get(node);
        if (last) now.set(node, around(last, box));
      }
    }
    before = now;
    const regions = toRegions(now.values());
    if (JSON.stringify(regions) !== JSON.stringify(exact)) exactSince = performance.now();
    exact = regions;
    send(toRegions([...now.values(), ...held.map(toBox)]));
    if (!leaving && sent !== JSON.stringify(exact)) letGo();
    if (moving || (pulsing && performance.now() < watchedUntil)) nextFrame();
  };
  const nextFrame = () => {
    if (!frame) frame = requestAnimationFrame(measure);
  };
  const schedule = () => {
    changed = true;
    nextFrame();
  };

  const changes = new MutationObserver(schedule);
  changes.observe(document.body, {
    subtree: true,
    childList: true,
    characterData: true,
    attributes: true,
    attributeFilter: ["style", "class"],
  });
  // A hover starts a transition without changing the page.
  const starts = ["transitionrun", "animationstart"];
  for (const name of starts) document.addEventListener(name, schedule);
  window.addEventListener("resize", schedule);
  void document.fonts?.ready.then(schedule);
  schedule();

  return () => {
    cancelAnimationFrame(frame);
    frame = -1;
    if (leaving) clearTimeout(leaving);
    changes.disconnect();
    for (const name of starts) document.removeEventListener(name, schedule);
    window.removeEventListener("resize", schedule);
  };
}
