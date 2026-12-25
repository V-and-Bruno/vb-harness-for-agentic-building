// SPDX-License-Identifier: LicenseRef-MITNC-1.0
// Copyright 2026 V and Bruno LLC

// npm start. Plain JavaScript that old versions of Node.js can read, so they can say what is missing.
const [major, minor] = process.versions.node.split(".").map(Number);
if (major > 22 || (major === 22 && minor >= 18)) {
  import("../src/cli/main.ts");
} else {
  console.error(`VB Harness needs Node.js 22.18 or newer. This is ${process.versions.node}.\nGet the current one from https://nodejs.org/, then run this again.`);
  process.exitCode = 1;
}
