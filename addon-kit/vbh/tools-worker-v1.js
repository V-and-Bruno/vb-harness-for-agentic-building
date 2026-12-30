// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

// "vbh" as a tool has it, version 1: the reading half of v1.js, under the same names, so a file can serve the page and the tools.
const waiting = new Map();
let last = 0;

function send(method, params = {}) {
  const id = ++last;
  return new Promise((done, fail) => {
    waiting.set(id, { done, fail });
    self.postMessage({ id, method, params });
  });
}

self.vbh = Object.freeze({
  info: () => send("info"),
  storage: Object.freeze({ get: (key) => send("storage.get", { key }), keys: () => send("storage.keys") }),
  async request(url, { method = "GET", headers = {}, body } = {}) {
    const answer = await send("request", { url: String(url), method, headers, body });
    return { ...answer, json: () => JSON.parse(answer.text) };
  },
});

/** tools.js, or a file it imports, could not be loaded. */
export function failed(error) {
  self.postMessage({ done: { error: `tools.js does not run: ${String(error?.message ?? error).replace(/https?:\/\/\S*\/([^/\s]+)/g, "$1")}. Is every file it imports there, with its whole name?` } });
}

/** Run the one tool that is asked for. @param tools what tools.js exports */
export function begin(tools) {
  self.addEventListener("message", async ({ data }) => {
    if (data.run !== undefined) {
      const { tool, inputs } = data.run;
      try {
        if (typeof tools[tool] !== "function") throw new Error(`tools.js has no "export function ${tool}"`);
        const result = await tools[tool](inputs);
        self.postMessage({ done: { result: result === undefined ? null : JSON.parse(JSON.stringify(result)) } });
      } catch (error) {
        self.postMessage({ done: { error: String(error?.message ?? error) } });
      }
      return;
    }
    const call = waiting.get(data.id);
    waiting.delete(data.id);
    if (data.error !== undefined) call?.fail(new Error(data.error));
    else call?.done(data.result);
  });
  self.postMessage({ ready: true });
}
