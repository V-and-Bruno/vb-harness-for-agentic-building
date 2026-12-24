// SPDX-License-Identifier: LicenseRef-MITNC-1.0
// Copyright 2026 V and Bruno LLC

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as net from "node:net";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { walk } from "../../src/fsx.ts";
import { decodePath } from "../../src/ui/http.ts";
import { CSP, HOST, PUBLIC_DIR } from "../../src/ui/server.ts";
import { withDir } from "../support/helpers.ts";
import { TOKEN, type Ui, request, withUi } from "../support/ui.ts";

const ui = (body: (ui: Ui) => Promise<void>) => () => withDir((tmp) => withUi(tmp, {}, body));
const JSON_TYPE = { "Content-Type": "application/json" };
const script = walk(PUBLIC_DIR).filter((f) => f.endsWith(".js")).map((f) => fs.readFileSync(`${PUBLIC_DIR}${f}`, "utf8")).join("\n");

/** @returns the status of raw bytes sent to the server */
function raw(port: number, bytes: string | Buffer): Promise<number> {
  return new Promise((done, fail) => {
    let text = "";
    const socket = net.connect(port, HOST, () => socket.write(bytes));
    socket.on("data", (d) => (text += d)).once("error", fail).once("close", () => done(Number(/^HTTP\/1\.1 (\d+)/.exec(text)?.[1])));
  });
}

test("the page carries the token and a strict CSP", ui(async ({ get }) => {
  assert.equal(HOST, "127.0.0.1");
  const page = await get("/");
  assert.equal(page.status, 200);
  assert.ok(page.body.includes(`<meta name="harness-token" content="${TOKEN}">`));
  assert.equal(page.headers["content-security-policy"], CSP);
  for (const part of ["default-src 'self'", "script-src 'self'", "frame-ancestors 'none'", "form-action 'none'"]) assert.ok(CSP.includes(part), part);
  assert.equal(page.headers["x-content-type-options"], "nosniff");
  assert.ok(!Object.keys(page.headers).some((h) => h.startsWith("access-control-")), "no CORS headers");
  assert.equal((await get("/fonts/InterVariable.woff2")).headers["content-type"], "font/woff2");
}));

test("nothing outside the page's folder is served", ui(async ({ get }) => {
  for (const path of ["/../config.json", "/..%2fconfig.json", "/js/..%2f..%2fapp.ts", "/fonts/..%2F..%2Fserver.ts", "/index.html", "/pair.html", "/config.json"]) assert.equal((await get(path)).status, 404, path);
}));

test("foreign hosts are refused", ui(async ({ get, port }) => {
  for (const Host of ["evil.example", `evil.example:${port}`, "127.0.0.1", "127.0.0.1:1", `127.0.0.1.evil.example:${port}`]) assert.equal((await get("/", { Host })).status, 421, Host);
  for (const Host of [`localhost:${port}`, `[::1]:${port}`]) assert.equal((await get("/api/state", { Host })).status, 200, Host);
}));

test("state changes need the token and the app's origin", ui(async ({ port, post }) => {
  const Origin = `http://127.0.0.1:${port}`;
  const send = async (headers: Record<string, string>) => (await request(port, "POST", "/api/chats", { headers, body: {} })).status;
  assert.equal(await send({ ...JSON_TYPE, Origin }), 403, "no token");
  assert.equal(await send({ ...JSON_TYPE, Origin, "X-Harness-Token": "x".repeat(64) }), 403);
  assert.equal(await send({ ...JSON_TYPE, "X-Harness-Token": TOKEN }), 403, "no Origin");
  assert.equal(await send({ ...JSON_TYPE, "X-Harness-Token": TOKEN, Origin: "http://evil.example" }), 403);
  assert.equal(await send({ "Content-Type": "text/plain", "X-Harness-Token": TOKEN, Origin }), 400);
  assert.equal((await request(port, "DELETE", "/api/chats")).status, 405);
  const created = await post("/api/chats");
  assert.equal(created.status, 200);
  assert.match(created.json.id, /^c\d{8}-\d{6}-[0-9a-f]{6}$/);
}));

test("no route runs a command", ui(async ({ post }) => {
  assert.equal((await post("/api/providers/action", { kind: "ollama", action: "run", model: "x" })).status, 400);
  for (const path of ["/api/exec", "/api/shell"]) assert.equal((await post(path, { cmd: "ls" })).status, 404);
}));

test("malformed requests are refused", ui(async ({ port }) => {
  const head = (method: string, path: string, more: string): string => `${method} ${path} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: close\r\n${more}\r\n\r\n`;
  const statuses = await Promise.all([
    raw(port, head("GET", "/api/state", "Content-Length: 1\r\nContent-Length: 2")), raw(port, head("GET", "/api/state", "Content-Length: abc")),
    raw(port, `${head("POST", "/api/chats", "Transfer-Encoding: chunked")}0\r\n\r\n`),
    raw(port, Buffer.concat([Buffer.from(head("POST", "/api/chats", "Content-Type: application/json\r\nContent-Length: 2")), Buffer.from([0xff, 0xfe])])),
    raw(port, head("POST", "/api/chats", "Content-Length: 9999999")), raw(port, head("GET", "/%zz", "X-A: 1")),
  ]);
  assert.deepEqual(statuses, [400, 400, 501, 400, 413, 400]);
  assert.equal(decodePath("/a+b%20c"), "/a+b c");
}));

test("the page never parses model output as HTML, and loads nothing from elsewhere", () => {
  for (const sink of ["innerHTML", "outerHTML", "insertAdjacentHTML", "document.write", "eval(", "new Function", "DOMParser", "createContextualFragment", "srcdoc"]) assert.ok(!script.includes(sink), sink);
  assert.ok(script.includes("textContent"));
  const read = (name: string): string => fs.readFileSync(`${PUBLIC_DIR}${name}`, "utf8");
  const html = read("index.html") + read("pair.html");
  assert.doesNotMatch(html, /<script(?![^>]*\bsrc=)/, "no inline scripts");
  assert.doesNotMatch(html, /\son\w+=/, "no inline event handlers");
  assert.doesNotMatch(html + read("app.css"), /https?:\/\/(?!127\.0\.0\.1)/, "no CDN");
});

// Every POST sits in a handler of a click or key press; the modules that draw what a model wrote cannot send anything.
test("model output cannot start actions", () => {
  for (const name of ["markdown", "diff"]) {
    const js = fs.readFileSync(`${fileURLToPath(new URL("../../src/ui/public/js/", import.meta.url))}${name}.js`, "utf8");
    for (const call of ["post(", "fetch(", "api.js"]) assert.ok(!js.includes(call), `${name}.js: ${call}`);
  }
});
