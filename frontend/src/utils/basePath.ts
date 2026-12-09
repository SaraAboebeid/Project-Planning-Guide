/* Serving the app from a subfolder (e.g. https://server/renovation-planner/).

   BASE_PATH in .env is read at build time by vite.config.ts and becomes Vite's
   `base`, so import.meta.env.BASE_URL is "/renovation-planner/" there and "/" for
   a normal install. Everything below is a no-op when BASE is "".

   - withBase("/x")       for URLs that are not fetched: <img src>, <iframe src>,
                          <a href>, window.open.
   - installBasePath()    makes fetch / XMLHttpRequest / EventSource add the
                          subfolder to root-relative and same-origin URLs, so the
                          many "/api/..." calls in the app need no changes.
   The 3D viewer pages get the same patch from public/base-path.js. */

export const BASE = (import.meta.env.BASE_URL || "/").replace(/\/$/, "");

const has = (path: string) => path === BASE || path.startsWith(BASE + "/");

/** "/x" -> "/renovation-planner/x". Leaves full URLs and already prefixed paths alone. */
export function withBase(u: string): string {
  if (!BASE || !u.startsWith("/") || u.startsWith("//") || has(u)) return u;
  return BASE + u;
}

/** Same as withBase, plus full URLs on this site ("http://this-host/api/x"). */
function fix(u: string): string {
  if (!BASE) return u;
  if (u.startsWith("/") && !u.startsWith("//")) return withBase(u);
  try {
    const url = new URL(u);
    if (url.origin !== window.location.origin || has(url.pathname)) return u;
    url.pathname = BASE + url.pathname;
    return url.toString();
  } catch {
    return u;          // relative ("data.json") or not a URL: the browser resolves it as usual
  }
}

export function installBasePath() {
  if (!BASE || (window as unknown as { __basePathInstalled?: boolean }).__basePathInstalled) return;
  (window as unknown as { __basePathInstalled?: boolean }).__basePathInstalled = true;

  const f = window.fetch.bind(window);
  window.fetch = (input: RequestInfo | URL, init?: RequestInit) => {
    if (typeof input === "string") return f(fix(input), init);
    if (input instanceof URL) return f(fix(input.toString()), init);
    const u = fix(input.url);
    return f(u === input.url ? input : new Request(u, input), init);
  };

  const open = XMLHttpRequest.prototype.open;
  XMLHttpRequest.prototype.open = function (this: XMLHttpRequest, method: string, url: string | URL, ...rest: unknown[]) {
    return (open as (...a: unknown[]) => void).call(this, method, fix(String(url)), ...rest);
  } as typeof XMLHttpRequest.prototype.open;

  const ES = window.EventSource;
  if (ES) {
    window.EventSource = class extends ES {
      constructor(url: string | URL, init?: EventSourceInit) { super(fix(String(url)), init); }
    } as typeof EventSource;
  }
}
