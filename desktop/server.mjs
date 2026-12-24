// SPDX-License-Identifier: LicenseRef-MITNC-1.0
// Copyright 2026 V and Bruno LLC

import { uiCommand } from "../src/cli/ui-command.ts";

// The harness itself, in a helper process of the desktop app, so a long check never freezes the window. It is the same
// `harness ui` that serves a browser. It tells the window its address, and stops in order when it is asked to.

const { parentPort } = process;
const stopped = new Promise((done) => parentPort.on("message", ({ data }) => { if (data === "stop") done(); }));
const io = {
  env: { ...process.env },
  out: (line = "") => {
    const url = /^harness app: (http:\S+)/.exec(line)?.[1];
    if (url) parentPort.postMessage({ url });
  },
  err: (line = "") => console.error(line),
  ask: () => Promise.resolve(null),
};

const [config] = process.argv.slice(2);
const serve = (port) => uiCommand(["--no-open", "--port", String(port), "--config", config], io, stopped);
try {
  // The usual port keeps drafts and choices, which belong to the address; another harness may already have it.
  await serve(4567).catch((error) => /already in use/.test(error.message) ? serve(0) : Promise.reject(error));
  process.exit(0);
} catch (error) {
  parentPort.postMessage({ error: error.message });
}
