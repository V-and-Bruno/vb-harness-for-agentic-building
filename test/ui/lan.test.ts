// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

import assert from "node:assert/strict";
import * as fs from "node:fs";
import { test } from "node:test";
import { ConfigError } from "../../src/errors.ts";
import { join } from "../../src/fsx.ts";
import { type Reply, type Request, jsonReply } from "../../src/ui/http.ts";
import { Lan, isPrivateIpv4, privateAddresses } from "../../src/ui/lan.ts";
import { Server } from "../../src/ui/server.ts";
import { ROOT } from "../support/helpers.ts";

const IP = "192.168.1.20";
const TOKEN = "c".repeat(64);
const JSON_TYPE = { "content-type": "application/json" };

interface Setup {
  server: Server;
  seen: string[];
  lan(method: string, path: string, headers?: Record<string, string>, body?: string): Promise<Reply>;
  local(method: string, path: string, body?: string): Promise<Reply>;
  origin: Record<string, string>;
  /** @returns the headers of a paired device's POST */
  pair(): Promise<Record<string, string>>;
}

/** A server whose LAN side is asked directly, without a second listener. */
async function withServer(lan: Lan | null, body: (s: Setup) => Promise<void>): Promise<void> {
  const seen: string[] = [];
  const app = { call: async (r: Request) => {
    seen.push(`${r.method} ${r.path}`);
    return jsonReply({ ok: true });
  } };
  const server = await Server.start({ app, token: TOKEN, lan, listenLan: false }, 0);
  const lanHost = `${IP}:${server.port}`;
  const origin = { origin: `http://${lanHost}`, ...JSON_TYPE };
  const ask: Setup["lan"] = (method, path, headers = {}, text = "") => server.respond({ method, path, query: {}, headers: { host: lanHost, ...headers }, body: text }, "lan");
  const host = `127.0.0.1:${server.port}`;
  const local: Setup["local"] = (method, path, text = "{}") =>
    server.respond({ method, path, query: {}, headers: { host, "x-harness-token": TOKEN, origin: `http://${host}`, ...JSON_TYPE }, body: text });
  try {
    await body({ server, seen, lan: ask, local, origin, pair: async () => {
      const { code } = jsonOf(await local("GET", "/api/lan"));
      const r = await ask("POST", "/api/lan/pair", origin, JSON.stringify({ code }));
      assert.equal(r.status, 200);
      assert.match(r.headers["Set-Cookie"] ?? "", /^harness_session=[0-9a-f]{64}; Path=\/; HttpOnly; SameSite=Strict$/);
      return { ...origin, cookie: r.headers["Set-Cookie"]?.split(";")[0] ?? "", "x-harness-token": TOKEN };
    } });
  } finally {
    await server.stop();
  }
}
const jsonOf = (r: Reply): any => JSON.parse(String(r.body));

test("only private addresses are accepted, never every interface", () => {
  for (const ip of ["10.0.0.5", "172.16.0.1", "172.31.255.254", "192.168.1.20"]) assert.ok(isPrivateIpv4(ip), ip);
  for (const ip of ["0.0.0.0", "127.0.0.1", "8.8.8.8", "172.32.0.1", "192.169.0.1", "100.64.0.1", "192.168.1", "192.168.1.256", "::1", "example.lan"]) {
    assert.ok(!isPrivateIpv4(ip), ip);
    assert.throws(() => new Lan(ip, 4567), ConfigError);
  }
  assert.deepEqual(privateAddresses(["127.0.0.1", "8.8.8.8", "192.168.0.7", "10.0.0.1"]), ["192.168.0.7", "10.0.0.1"]);
  assert.ok(!fs.readFileSync(join(ROOT, "src/ui/server.ts"), "utf8").includes("0.0.0.0"));
});

test("the code expires, locks after wrong tries and pairs one device", () => {
  let now = 0;
  const lan = new Lan(IP, 4567, () => now);
  let { code } = lan.view();
  assert.match(code, /^\d{6}$/);
  assert.throws(() => lan.pair(code === "000000" ? "111111" : "000000"), /wrong code \(4 tries left\)/);
  const session = lan.pair(code);
  assert.ok(lan.isPaired(`other=1; harness_session=${session}`));
  assert.ok(!lan.isPaired(`harness_session=${"0".repeat(64)}`));
  assert.ok(!lan.isPaired(undefined));
  assert.throws(() => lan.pair(code), ConfigError, "a code pairs one device");

  code = lan.renewCode();
  for (let i = 0; i < 5; i += 1) assert.throws(() => lan.pair("x"), ConfigError);
  assert.throws(() => lan.pair(code), /too many wrong codes/, "locked, even for the right code");
  code = lan.renewCode();
  now += 600_001;
  assert.throws(() => lan.pair(code), /expired/);
  lan.stop();
  assert.ok(!lan.isPaired(`harness_session=${session}`), "stop signs every device out");
  assert.throws(() => lan.pair(lan.renewCode()), /off/);
});

test("an unpaired device gets only the pairing page", () => withServer(new Lan(IP, 1), async ({ server, lan, seen, origin }) => {
  const page = await lan("GET", "/");
  assert.equal(page.status, 200);
  assert.ok(String(page.body).includes("Pair this device"));
  assert.ok(!String(page.body).includes(TOKEN), "no token before pairing");
  assert.equal((await lan("GET", "/pair.js")).status, 200);
  for (const file of ["/app.webmanifest", "/icon-small.png", "/icon-large.png", "/icon-touch.png"]) assert.equal((await lan("GET", file)).status, 200, file);
  assert.equal((await lan("GET", "/api/state")).status, 401);
  assert.equal((await lan("POST", "/api/chats", { ...origin, "x-harness-token": TOKEN }, "{}")).status, 401);
  assert.equal((await lan("GET", "/", { host: `127.0.0.1:${server.port}` })).status, 421);
  assert.equal((await lan("POST", "/api/lan/pair", { origin: "http://evil.example", ...JSON_TYPE }, '{"code":"1"}')).status, 403);
  assert.ok(!seen.some((r) => r.includes("/api")), "no API call reached the app before pairing");
}));

test("a paired device may build, but not run commands, change settings or touch code", () => withServer(new Lan(IP, 1), async ({ lan, seen, pair }) => {
  const paired = await pair();
  const [chat, run] = ["/api/chats/c20260101-000000-abcdef", "/api/runs/r20260101-000000-abcd"];
  assert.equal((await lan("GET", "/api/state", paired)).status, 200);
  for (const path of ["/api/chats", `${chat}/compact`, `${chat}/clear`, `${run}/resume`]) assert.equal((await lan("POST", path, paired, "{}")).status, 200, path);
  for (const path of ["/api/settings", "/api/config", "/api/appearance", "/api/providers/use", "/api/providers/action", "/api/assistants/install", "/api/projects/link", "/api/projects/clone", "/api/projects/pick",
    "/api/projects/init-git", "/api/projects/fix", `${run}/fix`, `${run}/file`, `${run}/check`, "/api/previews/start", "/api/publish/press", "/api/import/sessions", "/api/files/find", "/api/files/open", "/api/import/chats", "/api/lan/start", "/api/lan/stop", "/api/lan/code"]) {
    assert.equal((await lan("POST", path, paired, "{}")).status, 403, path);
  }
  for (const path of ["/api/providers", "/api/settings", "/api/doctor", "/api/lan", "/api/previews", "/api/publish", "/api/import", `${run}/changes`, `${run}/files`, `${run}/file`, `${run}/still`, "/api/progress", "/api/collection", "/api/design/state"]) assert.equal((await lan("GET", path, paired)).status, 403, path);
  const { "x-harness-token": _, ...noToken } = paired;
  assert.equal((await lan("POST", "/api/chats", noToken, "{}")).status, 403, "the token is still needed");
  assert.ok(!seen.includes("POST /api/settings"));
}));

test("a paired device may chat, but not read a project's files", () => withServer(new Lan(IP, 1), async ({ lan, local, seen, pair }) => {
  const paired = await pair();
  const send = "/api/chats/c20260101-000000-abcdef/send";
  assert.equal((await lan("POST", send, paired, '{"text":"hi","mode":"chat"}')).status, 200);
  const before = seen.length;
  for (const body of ['{"text":"hi","reads":"shop"}', '{"text":"hi","reads":null}', '{"text":"hi","\\u0072eads":"shop"}']) assert.equal((await lan("POST", send, paired, body)).status, 403, body);
  assert.equal(seen.length, before, "it never reaches the app");
  assert.equal((await local("POST", send, '{"text":"hi","reads":"shop"}')).status, 200, "the computer itself may");
}));

test("the computer turns LAN mode on and off", async () => {
  await withServer(null, async ({ server, local }) => {
    assert.deepEqual(jsonOf(await local("GET", "/api/lan")), { on: false });
    assert.equal((await local("POST", "/api/lan/start", '{"ip":"8.8.8.8"}')).status, 400, "public addresses are refused");
    const { on, url } = jsonOf(await local("POST", "/api/lan/start", JSON.stringify({ ip: IP })));
    assert.deepEqual([on, url], [true, `http://${IP}:${server.port}/`]);
  });
  const given = new Lan(IP, 1);
  await withServer(given, async ({ server, lan, local, pair }) => {
    assert.equal(server.lan, given);
    const view = jsonOf(await local("GET", "/api/lan"));
    assert.deepEqual([view.url, view.locked, view.devices, Array.isArray(view.interfaces)], [`http://${IP}:${server.port}/`, false, 0, true]);
    const paired = await pair();
    const { devices, code } = jsonOf(await local("GET", "/api/lan"));
    assert.equal(devices, 1);
    assert.notEqual(jsonOf(await local("POST", "/api/lan/code")).code, code);
    assert.deepEqual(jsonOf(await local("POST", "/api/lan/stop")), { on: false });
    assert.equal((await lan("GET", "/api/state", paired)).status, 403, "after Stop sharing nothing answers on the network");
    assert.equal((await lan("GET", "/")).status, 403);
  });
});
