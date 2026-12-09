/* Serving from a subfolder (e.g. https://server/renovation-planner/): the static
   pages (3D viewers, home-screen background, facade capture) load this first.
   The subfolder is wherever this file was loaded from, so nothing is configured
   here. It makes fetch / XMLHttpRequest / EventSource add the subfolder to
   root-relative and same-origin URLs ("/api/..."), and sets window.__BASE_PATH.
   Same logic as frontend/src/utils/basePath.ts; a no-op at the site root. */
(function () {
  var me = document.currentScript && document.currentScript.src;
  var BASE = me ? new URL(me).pathname.replace(/\/base-path\.js$/, "") : "";
  window.__BASE_PATH = BASE;
  if (!BASE || window.__basePathInstalled) return;
  window.__basePathInstalled = true;

  function has(p) { return p === BASE || p.indexOf(BASE + "/") === 0; }
  function fix(u) {
    u = String(u);
    if (u.charAt(0) === "/" && u.charAt(1) !== "/") return has(u) ? u : BASE + u;
    try {
      var url = new URL(u);
      if (url.origin !== location.origin || has(url.pathname)) return u;
      url.pathname = BASE + url.pathname;
      return url.toString();
    } catch (e) { return u; }
  }
  window.__withBase = fix;

  var f = window.fetch.bind(window);
  window.fetch = function (input, init) {
    if (typeof input === "string" || input instanceof URL) return f(fix(input), init);
    var u = fix(input.url);
    return f(u === input.url ? input : new Request(u, input), init);
  };
  var open = XMLHttpRequest.prototype.open;
  XMLHttpRequest.prototype.open = function (method, url) {
    var a = Array.prototype.slice.call(arguments);
    a[1] = fix(url);
    return open.apply(this, a);
  };
  if (window.EventSource) {
    var ES = window.EventSource;
    window.EventSource = function (url, init) { return new ES(fix(url), init); };
    window.EventSource.prototype = ES.prototype;
  }
})();
