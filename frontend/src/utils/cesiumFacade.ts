/* Wall photos from Google's photorealistic 3D city model (Cesium), the second
   source for the Step 3 window-share reading after Street View (2026-12-01).

   One invisible frame hosts public/facade_capture.html for the whole session;
   captures go through it one at a time (it has a single camera). Same origin, so
   the planner calls the page's captureWall() directly. */
import { withBase } from "./basePath";

type CaptureFn = (w: { lat: number; lon: number; normalDeg: number; widthM: number; heightM: number }) => Promise<string | null>;

let frame: HTMLIFrameElement | null = null;
let loaded: Promise<CaptureFn | null> | null = null;
let queue: Promise<unknown> = Promise.resolve();

function capturePage(): Promise<CaptureFn | null> {
  if (loaded) return loaded;
  loaded = new Promise((resolve) => {
    frame = document.createElement("iframe");
    frame.src = withBase("/facade_capture.html");
    frame.title = "3D city model capture";
    frame.setAttribute("aria-hidden", "true");
    frame.tabIndex = -1;
    // Rendered (WebGL needs a real, on-screen size to draw) but invisible and
    // out of the way: fully transparent, behind the page, no pointer events.
    Object.assign(frame.style, {
      position: "fixed", left: "0", top: "0", width: "1200px", height: "900px",
      opacity: "0", pointerEvents: "none", zIndex: "-1", border: "0",
    });
    const giveUp = window.setTimeout(() => resolve(null), 60000);
    frame.onload = async () => {
      const win = frame?.contentWindow as (Window & { captureReady?: Promise<boolean>; captureWall?: CaptureFn }) | null;
      const ok = await (win?.captureReady ?? Promise.resolve(false)).catch(() => false);
      window.clearTimeout(giveUp);
      resolve(ok && win?.captureWall ? win.captureWall.bind(win) : null);
    };
    document.body.appendChild(frame);
  });
  return loaded;
}

/** A JPEG (base64) of the wall seen square-on in the 3D city model, or null when
 *  the model is unavailable (no Cesium ion token, offline) or the capture failed. */
export function captureWallFrom3D(w: Parameters<CaptureFn>[0]): Promise<string | null> {
  const run = queue.then(async () => {
    const capture = await capturePage();
    if (!capture) return null;
    try { return await capture(w); } catch { return null; }
  });
  queue = run.catch(() => null);
  return run;
}
