const v = "1.6.0", a = Symbol.for("@benqoder/beam/connection-bootstrap/v1"), E = 1e4, p = 15e3;
function h(e, n) {
  c()[a] === e && (c()[a] = { document: e.document, version: e.version, state: n, discard() {
  } });
}
const c = () => globalThis;
function d(e) {
  try {
    performance.mark(`beam:bootstrap:${e}`);
  } catch {
  }
}
function _() {
  var n, t;
  const e = globalThis;
  return e.__BEAM_DISABLE_AUTO_CONNECT__ ? !1 : typeof e.__BEAM_AUTO_CONNECT__ == "boolean" ? e.__BEAM_AUTO_CONNECT__ : ["1", "true", "yes", "on"].includes(
    ((t = (n = document.querySelector('meta[name="beam-auto-connect"]')) == null ? void 0 : n.getAttribute("content")) == null ? void 0 : t.trim().toLowerCase()) ?? ""
  );
}
function g() {
  var s, i;
  const e = ((s = document.querySelector('meta[name="beam-endpoint"]')) == null ? void 0 : s.getAttribute("content")) ?? "/beam", n = ((i = document.querySelector('meta[name="beam-token"]')) == null ? void 0 : i.getAttribute("content")) ?? "";
  if (!n || !e.startsWith("/") || e.startsWith("//")) return null;
  const t = new URL(e, location.origin);
  return t.origin !== location.origin || t.hash || t.username || t.password ? null : (t.protocol = location.protocol === "https:" ? "wss:" : "ws:", { url: t.href, token: n });
}
function y(e) {
  try {
    const n = JSON.parse(atob(e.split(".")[0]));
    return typeof n.exp == "number" && (!Number.isFinite(n.exp) || n.exp - Date.now() <= p);
  } catch {
    return !1;
  }
}
function L() {
  var m;
  if (typeof window > "u" || typeof document > "u" || typeof WebSocket > "u") return !1;
  const e = c()[a];
  if ((m = window.beam) != null && m.runtime)
    return e == null || e.discard(), !1;
  if ((e == null ? void 0 : e.document) === document && e.state !== "pending") return !1;
  let n;
  try {
    n = g();
  } catch {
    n = null;
  }
  if (!_() || navigator.onLine === !1 || document.visibilityState === "hidden" || !["http:", "https:"].includes(location.protocol) || !n || y(n.token))
    return e == null || e.discard(), !1;
  if ((e == null ? void 0 : e.document) === document && e.state === "pending")
    return e.version === v && e.url === n.url && e.token === n.token ? !0 : (e.discard(), !1);
  e == null || e.discard();
  let t;
  try {
    t = new WebSocket(n.url);
  } catch {
    return !1;
  }
  d("start");
  const s = document, i = window;
  let u;
  const l = () => {
    r.state !== "discarded" && d("open");
  }, o = () => r.discard(), f = () => {
    s.visibilityState === "hidden" && r.discard();
  }, r = {
    document,
    version: v,
    ...n,
    socket: t,
    state: "pending",
    detach(b = !1) {
      clearTimeout(u), b || t.removeEventListener("open", l), t.removeEventListener("message", o), t.removeEventListener("error", o), t.removeEventListener("close", o), i.removeEventListener("pagehide", o), i.removeEventListener("offline", o), s.removeEventListener("visibilitychange", f);
    },
    discard() {
      if (!(r.state === "adopted" || r.state === "discarded")) {
        r.state = "discarded", r.detach(), h(r, "discarded"), d("discard");
        try {
          t.close(1e3, "Unused bootstrap");
        } catch {
        }
      }
    }
  };
  return c()[a] = r, t.addEventListener("open", l, { once: !0 }), t.addEventListener("message", o), t.addEventListener("error", o), t.addEventListener("close", o), i.addEventListener("pagehide", o), i.addEventListener("offline", o), s.addEventListener("visibilitychange", f), u = setTimeout(o, E), !0;
}
L();
export {
  L as bootstrapBeamConnection
};
