// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

import { post } from "./api.js";
import { el } from "./dom.js";

// Runs the tools of add-ons while a reply uses them. Each call gets a hidden frame of its own without an origin (addon-kit/
// vbh/tools-v1.js), which is gone afterwards. All it can do is ask here, and the harness answers only what reads.

const running = new Map(); // by run: what ends it

/** @param {{run: string, url: string, tool: string, inputs: object}} call */
export function runTool({ run, url, tool, inputs }) {
  const frame = el("iframe", { hidden: true, sandbox: "allow-scripts", referrerpolicy: "no-referrer", "aria-hidden": "true", tabindex: "-1", src: url });
  const say = (data) => frame.contentWindow?.postMessage({ vbh: 1, ...data }, "*"); // it has no origin to name
  const at = (what) => `/api/addon-tools/${run}/${what}`;
  const take = (/** @type {MessageEvent} */ ev) => {
    if (ev.source !== frame.contentWindow || ev.data?.vbh !== 1) return;
    const { ready, done, id, method, params } = ev.data;
    if (ready === true) return say({ run: { tool, inputs } });
    if (done !== undefined) {
      stopTool(run);
      return void post(at("end"), typeof done?.error === "string" ? { error: done.error } : { result: done?.result ?? null }).catch((e) => post(at("end"), { error: e.message }).catch(() => {}));
    }
    if (typeof method === "string") void post(at("call"), { method, params: params ?? {} }).then(({ result }) => say({ id, result }), (e) => say({ id, error: e.message }));
  };
  window.addEventListener("message", take);
  running.set(run, () => {
    window.removeEventListener("message", take);
    frame.remove();
  });
  document.body.append(frame);
}

export function stopTool(run) {
  running.get(run)?.();
  running.delete(run);
}
