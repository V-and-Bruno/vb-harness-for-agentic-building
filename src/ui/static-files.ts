// SPDX-License-Identifier: LicenseRef-MITNC-1.0
// Copyright 2026 V and Bruno LLC

import * as fs from "node:fs";
import * as http from "node:http";
import { isDir, isFile, join, realpath } from "../fsx.ts";

const HOST = "127.0.0.1";
const TYPES: Readonly<Record<string, string>> = {
  html: "text/html; charset=utf-8", css: "text/css; charset=utf-8", js: "text/javascript; charset=utf-8", mjs: "text/javascript; charset=utf-8",
  json: "application/json; charset=utf-8", txt: "text/plain; charset=utf-8", svg: "image/svg+xml", png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg",
  gif: "image/gif", webp: "image/webp", ico: "image/x-icon", woff2: "font/woff2", mp3: "audio/mpeg", wav: "audio/wav", ogg: "audio/ogg", mp4: "video/mp4",
};

/**
 * The file a request asks for, or null. Hidden files (.env, .git) and anything outside the folder, also through a link,
 * are never given out.
 */
export function fileFor(dir: string, url: string): string | null {
  let path: string;
  try {
    path = decodeURIComponent(url.split(/[?#]/, 1)[0] ?? "");
  } catch {
    return null;
  }
  const parts = path.split("/").filter((p) => p !== "");
  if (parts.some((p) => p.startsWith(".") || /[\\:\0]/.test(p))) return null;
  let file = join(dir, ...parts);
  if (isDir(file)) file = join(file, "index.html");
  if (!isFile(file)) return null;
  const top = realpath(dir).replace(/\/$/, "");
  return realpath(file).startsWith(`${top}/`) ? file : null;
}

/** Shows a plain website that has no dev server of its own, on this computer only. */
export async function serveFolder(dir: string, port: number): Promise<{ readonly alive: boolean; readonly output: string; stop(): Promise<void> }> {
  const server = http.createServer((request, response) => {
    // Another website must not reach these files under a name of its own.
    const ours = request.headers.host === `${HOST}:${port}` || request.headers.host === `localhost:${port}`;
    const file = ours && (request.method === "GET" || request.method === "HEAD") ? fileFor(dir, request.url ?? "/") : null;
    if (file === null) {
      response.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" }).end("Not found");
      return;
    }
    const type = TYPES[file.slice(file.lastIndexOf(".") + 1).toLowerCase()] ?? "application/octet-stream";
    response.writeHead(200, { "Content-Type": type, "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" });
    if (request.method === "HEAD") response.end();
    else fs.createReadStream(file).once("error", () => response.destroy()).pipe(response);
  });
  await new Promise<void>((done, fail) => void server.once("error", fail).listen(port, HOST, done));
  let alive = true;
  return {
    get alive() { return alive; },
    output: "",
    stop: () => new Promise((done) => {
      alive = false;
      server.close(() => done());
      server.closeAllConnections();
    }),
  };
}
