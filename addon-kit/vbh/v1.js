// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

// How an add-on talks to VB Harness: version 1 of the interface (docs/add-ons.md). An add-on loads it with
// <script src="/vbh/v1.js"></script> and then has "vbh". What is here keeps its meaning in every later VB Harness; what
// is new comes as an addition, or as a v2.js next to this file.
(() => {
  "use strict";
  const host = window.parent;
  const waiting = new Map();
  let last = 0;

  function send(method, params = {}, { onText, signal } = {}) {
    if (host === window) return Promise.reject(new Error("Open this add-on in VB Harness: it does not work by itself."));
    if (signal?.aborted) return Promise.reject(new Error("stopped"));
    const id = ++last;
    return new Promise((done, fail) => {
      waiting.set(id, { done, fail, onText });
      try {
        host.postMessage({ vbh: 1, id, method, params }, "*");
      } catch (error) {
        waiting.delete(id); // something that cannot be sent, such as a function
        fail(error);
      }
      signal?.addEventListener("abort", () => host.postMessage({ vbh: 1, id, method: "stop" }, "*"), { once: true });
    });
  }

  const wear = (theme) => { document.documentElement.dataset.theme = theme === "light" ? "light" : "dark"; };
  window.addEventListener("message", ({ source, data }) => {
    if (source !== host || data?.vbh !== 1) return;
    if (data.theme) return wear(data.theme);
    const call = waiting.get(data.id);
    if (!call) return;
    if (data.piece !== undefined) return call.onText?.(data.piece);
    waiting.delete(data.id);
    if (data.error !== undefined) call.fail(new Error(data.error));
    else call.done(data.result);
  });

  // A fault is shown above the add-on, with a button that copies it: whoever builds it, a person or an AI, can read it there.
  const fault = (text) => { if (host !== window) host.postMessage({ vbh: 1, fault: String(text).slice(0, 2000) }, "*"); };
  const place = (file, line) => (file ? ` (${String(file).replace(location.origin, "")}${line ? `:${line}` : ""})` : "");
  window.addEventListener("error", (e) => fault(e.message ? `${e.message}${place(e.filename, e.lineno)}` : `could not load ${e.target?.src || e.target?.href || "a file"}`), true);
  window.addEventListener("unhandledrejection", (e) => fault(e.reason?.message ?? e.reason));
  document.addEventListener("securitypolicyviolation", (e) => fault(e.blockedURI === "inline"
    ? "Code inside the page is blocked. Move it to a .js file and load that with <script src=\"…\">."
    : `${e.blockedURI} is blocked: an add-on loads only its own files. For data from the internet, use vbh.request.${place(e.sourceFile, e.lineNumber)}`));

  const info = send("info").then((i) => (wear(i.theme), i));
  info.catch(() => {});

  window.vbh = Object.freeze({
    /** Settings, the model, and which VB Harness this is. */
    info: () => send("info"),
    /** What the add-on remembers: any JSON value, 5 MB in all. */
    storage: Object.freeze({
      get: (key) => send("storage.get", { key }),
      set: (key, value) => send("storage.set", { key, value }),
      remove: (key) => send("storage.remove", { key }),
      keys: () => send("storage.keys"),
    }),
    /** Reach an address the user agreed to. Keys are added on the way out. */
    async request(url, { method = "GET", headers = {}, body } = {}) {
      const answer = await send("request", { url: String(url), method, headers, body });
      return { ...answer, json: () => JSON.parse(answer.text) };
    },
    /** Ask the model the user chose. onText gets the answer piece by piece; the promise gives all of it. */
    ask: (prompt, { data, onText, signal } = {}) => send("ask", { prompt, data }, { onText, signal }),
    /** Give the user a file. */
    save: (name, text) => send("save", { name, text }),
    /** Open a page in the user's browser, after their yes. */
    open: (url) => send("open", { url: String(url) }),
  });
})();
