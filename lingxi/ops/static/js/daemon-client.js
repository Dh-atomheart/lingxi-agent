// lingxi dashboard — daemon auth bootstrap.
//
// The desktop shell opens `http://127.0.0.1:<port>/?bootstrap=<one-time nonce>`.
// The daemon consumes the nonce on that document request and returns the
// static shell with a token meta tag once. This script moves the token into
// this window's sessionStorage (so reloads keep working), strips it and the
// nonce from the visible URL, and wraps fetch so every same-origin /api/
// request carries it in X-Lingxi-Token. After the first load, the URL, browser
// history and Referer never contain the long-lived token; reloads use the
// stored token and the daemon serves the plain public shell. On the ordinary
// `lingxi dashboard` there is no token meta or stored token, so fetch is left
// untouched.
(() => {
  "use strict";
  const KEY = "lingxi-daemon-token";
  const meta = document.querySelector('meta[name="lingxi-daemon-token"]');
  const fromMeta = meta && meta.getAttribute("content");
  let token = null;
  try {
    if (fromMeta) {
      token = fromMeta;
      window.sessionStorage.setItem(KEY, token);
    } else {
      token = window.sessionStorage.getItem(KEY);
    }
  } catch (e) {
    /* Storage blocked: this load can still use the one-time meta token. */
    token = fromMeta || token;
  }
  if (meta) meta.remove();
  if (!token) return;
  window.lingxiDaemonMode = true;
  try {
    const here = new URL(window.location.href);
    let dirty = false;
    if (here.searchParams.has("bootstrap") || here.searchParams.has("token")) {
      here.searchParams.delete("bootstrap");
      here.searchParams.delete("token");
      dirty = true;
    }
    if (here.hash.length > 1) {
      const params = new URLSearchParams(here.hash.slice(1));
      if (params.has("token")) {
        params.delete("token");
        here.hash = params.toString();
        dirty = true;
      }
    }
    if (dirty) window.history.replaceState(null, "", here.pathname + here.search + here.hash);
  } catch (e) { /* history can be unavailable in an embedded test page */ }
  const nativeFetch = window.fetch.bind(window);
  const HEADER = "X-Lingxi-Token";
  window.fetch = function daemonFetch(input, init) {
    const raw = input instanceof Request ? input.url : String(input);
    let target;
    try {
      target = new URL(raw, window.location.href);
    } catch (e) {
      // Keep fetch's contract: malformed input is rejected by the native
      // fetch, not thrown synchronously from our wrapper.
      return nativeFetch(input, init);
    }
    if (target.origin !== window.location.origin || !target.pathname.startsWith("/api/")) {
      return nativeFetch(input, init);
    }
    const headers = new Headers(input instanceof Request ? input.headers : undefined);
    new Headers(init && init.headers).forEach((value, name) => headers.set(name, value));
    headers.set(HEADER, token);
    return nativeFetch(input, { ...(init || {}), headers });
  };
})();
