// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

// The hidden frame that runs one call of an add-on's tool (docs/add-ons.md). It has no origin of its own, so nothing can be
// kept in it. The add-on's tools.js runs in a worker, which has no page either: it can calculate, and ask through here.
(() => {
  "use strict";
  const host = window.parent;
  if (host === window) return;
  const at = (file) => JSON.stringify(new URL(file, location.href).href);
  const say = (data) => host.postMessage({ vbh: 1, ...data }, "*");
  // Not a module itself: browsers do not start one of those in a frame without an origin. It loads the two that are.
  const code = `import(${at("tools-worker-v1.js")}).then(({ begin, failed }) => import(${at("../tools.js")}).then(begin, failed));`;
  const worker = new Worker(URL.createObjectURL(new Blob([code], { type: "text/javascript" })));
  worker.onmessage = ({ data }) => say(data);
  worker.onerror = (e) => say({ done: { error: `tools.js does not run: ${e.message || "it stopped"}${e.lineno ? ` (${String(e.filename).split("/").pop()}:${e.lineno})` : ""}` } });
  window.addEventListener("message", ({ source, data }) => {
    if (source === host && data?.vbh === 1) worker.postMessage(data);
  });
})();
