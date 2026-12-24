// SPDX-License-Identifier: LicenseRef-MITNC-1.0
// Copyright 2026 V and Bruno LLC

import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import { ConfigError, HarnessError, codeOf, messageOf } from "../errors.ts";
import * as exec from "../exec.ts";
import { isFile } from "../fsx.ts";
import { App } from "../ui/app.ts";
import { Lan, NO_ADDRESS, privateAddresses } from "../ui/lan.ts";
import { Server } from "../ui/server.ts";
import { type Io, UsageError, parseFlags, pipelineFor } from "./io.ts";

const DEFAULT_PORT = 4567;

/**
 * harness ui: the local app on 127.0.0.1 (DESIGN.md 11.3). It opens the browser unless --no-open is given.
 * @param until ends the app; by default Ctrl+C does
 */
export async function uiCommand(args: readonly string[], io: Io, until: Promise<void> = interrupted()): Promise<number> {
  // --lan takes an optional address, which parseArgs cannot express.
  const at = args.indexOf("--lan");
  const address = at === -1 ? undefined : args[at + 1]?.startsWith("-") === false ? args[at + 1] : undefined;
  const rest = args.filter((_, i) => at === -1 || (i !== at && !(address !== undefined && i === at + 1)));
  const p = parseFlags(rest, { port: { type: "string" }, config: { type: "string" }, open: { type: "boolean" }, "no-open": { type: "boolean" } });
  if (p.rest.length > 0) throw new UsageError(`unexpected argument ${JSON.stringify(p.rest[0])}`);
  const port = Number(p.value("port") ?? DEFAULT_PORT);
  if (!Number.isInteger(port) || port < 0 || port > 65_535) throw new UsageError(`invalid argument: --port ${p.value("port")}`);
  const configPath = p.value("config") ?? "config.json";
  const token = randomBytes(32).toString("hex");
  const lan = at === -1 ? null : lanAt(address, port);
  // Progress lines of builds started from the app go to the log files only.
  const app = new App({ configPath, token, env: io.env, pipelineFor: (config, home, env) => pipelineFor(config, home, env, null) });
  let server: Server;
  try {
    server = await Server.start({ app, token, log: (message) => io.err(message), lan }, port);
  } catch (error) {
    if (codeOf(error) === undefined) throw error;
    const hint = codeOf(error) === "EADDRINUSE" ? `the port is already in use; try --port ${port + 1}` : messageOf(error);
    throw new ConfigError(`cannot listen on ${lan === null ? "127.0.0.1" : "the requested addresses"}:${port} (${hint})`);
  }
  app.reminding.start();
  io.out(`harness app: ${server.url} (Ctrl+C stops it)`);
  if (server.lan !== null) lanNotice(server.lan, io);
  if (!p.flag("no-open") && (p.flag("open") || process.stdout.isTTY || !isFile(configPath))) void openBrowser(server.url, io);
  await until;
  await Promise.all([server.stop(), app.close()]);
  return 0;
}

function lanAt(address: string | undefined, port: number): Lan {
  const ip = address ?? privateAddresses()[0];
  if (ip === undefined) throw new ConfigError(`--lan: ${NO_ADDRESS}`);
  return new Lan(ip, port);
}

// What LAN mode means, printed once at start.
function lanNotice(lan: Lan, io: Io): void {
  const { url, code } = lan.view();
  io.out(`LAN mode is on: open ${url} on a phone on this network and type the code ${code}.
  The code works for one device and 10 minutes; the app on this computer shows a new one.
  Only on a network you trust (home, not public Wi-Fi): traffic is not encrypted.
  A paired phone can chat and run builds; models, projects, code and settings stay on this computer.
  Stop sharing in the app's banner, or Ctrl+C here.`);
  if (isWsl() && lan.ip.startsWith("172.")) {
    io.out("  This looks like WSL's internal address, which phones cannot reach. Turn on WSL's mirrored networking and use the PC's address, or run the harness on Windows.");
  }
}

function isWsl(): boolean {
  try {
    return /microsoft/i.test(fs.readFileSync("/proc/version", "utf8"));
  } catch {
    return false;
  }
}

// A fixed argv per platform; the URL is the app's own (I3).
async function openBrowser(url: string, io: Io): Promise<void> {
  const argv = process.platform === "win32" ? ["rundll32", "url.dll,FileProtocolHandler", url] : process.platform === "darwin" ? ["open", url]
    : process.platform === "android" ? ["termux-open-url", url] : ["xdg-open", url];
  try {
    await exec.run(argv, { cwd: process.cwd(), env: io.env, timeoutSec: 10 });
  } catch (error) {
    if (!(error instanceof HarnessError)) throw error;
    io.err(`Open ${url} in your browser.`);
  }
}

function interrupted(): Promise<void> {
  return new Promise((done) => {
    process.once("SIGINT", () => done());
    process.once("SIGTERM", () => done());
  });
}
