// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

import * as fs from "node:fs";
import { join } from "../../src/fsx.ts";
import type { Json } from "../../src/parse.ts";
import { NODE } from "./helpers.ts";

// Stand-ins for assistants: a script that speaks the way the real tools do, and an assistants.json that describes it.

const TOOL = `
import * as fs from "node:fs";
const args = process.argv.slice(3);
const [mode] = args;
const say = (o) => console.log(JSON.stringify(o));
const log = (o) => fs.appendFileSync(process.argv[2], JSON.stringify(o) + "\\n");
if (mode === "status") say({ loggedIn: !args.includes("out"), email: "someone@example.com" });
else if (mode === "usage") console.log("Your plan\\nSession: 21% used, resets 3pm\\nWeek: 35% used, resets Friday");
else if (mode === "serve") {
  let got = "";
  process.stdin.on("data", (d) => {
    got += d;
    if (got.includes('"limits/read"')) { got = ""; say({ id: 0, result: {} }); say({ id: 1, result: { primary: { mins: 300, used: 64, at: 1900000000 }, secondary: { mins: 10080, used: 92, at: null } } }); }
  });
} else {
  let prompt = "";
  for await (const d of process.stdin) prompt += d;
  const pictures = args.filter((a) => a.startsWith("--see=")).map((a) => fs.readFileSync(a.slice(6)).toString("base64"));
  log({ args, pictures, prompt, cwd: process.cwd(), files: fs.readdirSync("."), secret: process.env.VBH_TEST_SECRET ?? null, key: process.env.TICKETS_KEY ?? null });
  const last = prompt.trimEnd().split("\\n").at(-1);
  if (last.includes("LIMIT")) { say({ type: "end", bad: true, why: "You have hit your 5-hour limit" }); process.exit(1); }
  if (last.includes("SILENT")) process.exit(0);
  if (last.includes("CRASH")) { console.error("boom"); process.exit(3); }
  if (last.includes("SLOW")) await new Promise((r) => setTimeout(r, 30000));
  say({ type: "think", t: "hmm" });
  say({ type: "used", list: [{ kind: "tool", name: "Read", path: "src/a.ts" }, { kind: "text" }] });
  console.log("not json");
  if (last.includes("ASK") && !prompt.includes("Answer of")) for (const t of ["Let me check. <as", 'k model="other">What is 2+2?</a', "sk>"]) say({ type: "text", t });
  else for (const t of ["You said: ", last, " ünï"]) say({ type: "text", t });
  if (last.includes("BOOK")) {
    const { mcpServers } = JSON.parse(fs.readFileSync(args[args.indexOf("--mcp") + 1], "utf8"));
    const { url } = mcpServers.vbh_addons;
    const ask = async (method, params, id = 1) => (await (await fetch(url, { method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", ...(id === null ? {} : { id }), method, params }) })).text());
    await ask("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "x", version: "1" } });
    await ask("notifications/initialized", {}, null);
    const { tools } = JSON.parse(await ask("tools/list", {})).result;
    say({ type: "used", list: [{ kind: "tool", name: "mcp__vbh_addons__" + tools[0].name }] });
    const { result } = JSON.parse(await ask("tools/call", { name: tools[0].name, arguments: { client: "Ann" } }));
    log({ url, tools, result });
    say({ type: "text", t: " BOOK SAYS " + result.content[0].text });
  }
  say({ type: "limits", five: 0.42, at: 1900000000 });
  if (last.includes("COUNT")) for (const reused of [30, 50]) say({ type: "count", fresh: 10, reused, wrote: 2 });
  say({ type: "end", bad: false });
}
`;

const EVENTS = [
  { is: { type: "text" }, text: "t" }, { is: { type: "think" }, thinking: "t" }, { is: { type: "used" }, each: "list", eachIs: { kind: "tool" }, read: "name", target: ["path"] },
  { is: { type: "limits" }, limits: [{ minutes: 300, used: "five", resets: "at", whole: 1 }] }, { is: { type: "end", bad: true }, error: "why" }, { is: { type: "count" }, usage: { in: ["fresh", "reused"], out: ["wrote"], cached: ["reused"] } },
];

export interface FakeTools { file: string; asked(): { args: string[]; pictures: string[]; prompt: string; cwd: string; files: string[]; secret: string | null; key: string | null }[] }

/** Three tools: "one" does everything, "two" serves its limits as JSON requests, "gone" is not installed. */
export function fakeTools(dir: string): FakeTools {
  const [script, log, file] = [join(dir, "tool.mjs"), join(dir, "asked.jsonl"), join(dir, "assistants.json")];
  fs.writeFileSync(script, TOOL);
  const run = (...args: string[]): string[] => [script, log, ...args];
  const tool = (label: string, over: Json = {}): Json => ({ label, command: NODE, site: "https://example.com", signIn: `${label} login`, contextTokens: 32000, models: [{ id: "default", label: "Default" }, { id: "big", label: "Big" }], events: EVENTS,
    status: { argv: run("status"), is: { loggedIn: true } }, ask: { argv: run("ask"), model: ["--model", "{model}"], read: ["--read"], noRead: ["--no-read"], mcp: ["--mcp", "{file}", "--allow", "{tools}"], end: ["-"] }, ...over });
  fs.writeFileSync(file, JSON.stringify({
    _comment: "for tests",
    one: tool("One", { limits: { argv: run("usage"), lines: [{ minutes: 300, match: "^Session: (\\d+)% used, resets (.+)$" }, { minutes: 10080, match: "^Week: (\\d+)% used, resets (.+)$" }] } }),
    two: tool("Two", { status: { argv: run("status", "out"), is: { loggedIn: true } }, ask: { argv: run("ask") }, limits: { argv: run("serve"), send: [{ method: "hello", id: 0 }, { method: "limits/read", id: 1 }], answer: { id: 1 },
      windows: ["primary", "secondary"].map((w) => ({ minutes: `result.${w}.mins`, used: `result.${w}.used`, resets: `result.${w}.at` })) } }),
    gone: tool("Gone", { command: "no-such-tool-here", noLimits: "It does not say." }),
  }));
  return { file, asked: () => (fs.existsSync(log) ? fs.readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l)) : []) };
}
