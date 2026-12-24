// SPDX-License-Identifier: LicenseRef-MITNC-1.0
// Copyright 2026 V and Bruno LLC

import { app, get, go, loadState, post } from "./api.js";
import { button, choices, confirmed, copyButton, dropdown, el, icon, problem } from "./dom.js";
import { limitGraph, loadLimits } from "./limits.js";

// Settings, Assistants: the tools the user signed in to. Settings, Skills and tools: tool servers, skills, and when a long
// chat is shortened.

const toggle = (label, on, change, title = null) => {
  const b = el("button", { type: "button", class: "toggle", role: "switch", "aria-checked": String(on), "aria-label": label, title, onclick: async () => {
    b.disabled = true;
    b.closest(".item, .setting")?.querySelector(":scope > .problem")?.remove();
    try {
      await change(!on);
    } catch (e) {
      b.closest(".item, .setting")?.append(problem(e.message));
    } finally {
      b.disabled = false;
    }
  } });
  return b;
};
const setting = (title, text, control) => el("div", { class: "setting" }, el("span", {}, title, el("small", { text })), control);

export async function assistantsTab(again) {
  const all = await get("/api/assistants");
  await loadLimits({ now: false });
  const change = async (action, body) => {
    await post(`/api/assistants/${action}`, body);
    await loadState();
    await loadLimits({ now: true });
    go("model");
    await again();
  };
  return [
    el("p", { text: "Use the plans you already pay for. Hand a chat over to one of these at any time, or let your models ask them for help. They read and answer; only VB Harness changes files, and only after your checks pass." }),
    ...all.map((a) => assistant(a, change)),
    el("div", { class: "row" }, button("Look again", again, { quiet: true, icon: "again" })),
    el("p", { class: "note", text: "You sign in with each tool itself, in a terminal. VB Harness never sees your password or key. What you send goes to that tool's company, and counts toward your plan." }),
  ];
}

function assistant(a, change) {
  const state = a.connected ? "connected" : !a.installed ? "not installed" : a.signedIn === false ? "not signed in" : "ready";
  const head = el("div", { class: "row" }, el("strong", { class: "assistant-name", text: a.label }), el("span", { class: a.connected ? "good" : "faint", text: state }), el("span", { class: "grow" }),
    a.connected ? button("Disconnect", () => change("disconnect", { id: a.id }), { quiet: true }) : a.installed ? button("Connect", () => change("connect", { id: a.id }), { primary: a.signedIn !== false }) :
      el("a", { class: "btn", href: a.site, target: "_blank", rel: "noopener noreferrer" }, icon("external"), "Install it"));
  const signIn = a.installed && a.signedIn === false && el("div", { class: "row" }, el("span", { text: "Sign in first. In a terminal, run" }), el("code", { text: a.signIn }), copyButton(a.signIn));
  if (!a.connected) return el("section", { class: "item" }, head, signIn);
  const custom = el("input", { class: "input", placeholder: "Another model's name", spellcheck: "false", "aria-label": "Another model's name" });
  const known = a.models.some((m) => m.id === a.model);
  return el("section", { class: "item" }, head, signIn, limitGraph(a.id),
    setting("Model", "Which of its models to use by default.", dropdown(`Model of ${a.label}`, [...a.models.map((m) => [m.id, m.label]), ...(known ? [] : [[a.model, a.model]])], a.model, (model) => change("connect", { id: a.id, model }))),
    el("details", {}, el("summary", {}, icon("right"), "Use another model by name"), el("div", { class: "row" }, custom, button("Use", () => change("connect", { id: a.id, model: custom.value.trim() })))),
    setting("Other models may ask it", "Up to 4 questions in one reply. Each one counts toward your plan.", toggle(`Other models may ask ${a.label}`, a.helper, (helper) => change("connect", { id: a.id, helper }))),
    setting("Writes the code in Build", a.builds ? "It plans, writes and reviews. Choose another model for that in Models." : "Until you turn this on, Build keeps using your current model.",
      a.builds ? el("span", { class: "tag", text: "in use" }) : button("Use for builds", async () => {
        if (await confirmed(`Build with ${a.label}?`, `${a.label} then plans, writes and reviews every build. The code it needs is sent to that tool, and a build can use a good part of your 5-hour limit.`, "Use it")) await change("connect", { id: a.id, everything: true });
      })));
}

export async function toolsTab(again) {
  if (!app.state.configured) return [el("p", { text: "Connect a model first." }), el("div", { class: "row" }, button("Open Models", () => go("settings", "models"), { primary: true }))];
  const c = await get("/api/connections");
  const save = async (body) => {
    await post("/api/connections", body);
    await loadState();
    await again();
  };
  return [
    el("h3", { text: "Writing" }), el("section", { class: "item" },
      setting("Suggest what comes next", c.canSuggest ? "Grey words appear while you write; press Tab to take them. Only a model on this computer makes them, never an assistant or an online one." : "Needs a model that runs on this computer. Open Models to add one.",
        c.canSuggest && toggle("Suggest what comes next", c.chat.suggest, (suggest) => save({ chat: { suggest } })))),
    el("h3", { text: "Long chats" }), el("section", { class: "item" },
      setting("Shorten by itself", "The older part becomes a summary, so the model keeps up. You can always do it by hand with /compact.", toggle("Shorten by itself", c.chat.autoCompact, (autoCompact) => save({ chat: { autoCompact } }))),
      c.chat.autoCompact && setting("When", "How full the model's memory may get first.", dropdown("When to shorten", [50, 60, 70, 80, 90, 95].map((n) => [n, `At ${n}%`]), c.chat.compactAt, (compactAt) => save({ chat: { compactAt } })))),
    el("h3", { text: "Models that others may ask" }), el("p", { text: "In a chat, and in Build with Agent on, a model can ask these for help. Questions in one reply run at the same time." }),
    el("section", { class: "item" }, c.profiles.map((p) => setting(p.model, p.assistant ? "Counts toward your plan" : p.name, toggle(`Others may ask ${p.name}`, c.helpers.includes(p.name), (on) => save({ helpers: on ? [...c.helpers, p.name] : c.helpers.filter((n) => n !== p.name) }))))),
    el("h3", { text: "Skills" }), el("p", { text: "Instructions for one kind of work. A model reads one when your request fits it, or when you start a message with its name, such as /review." }),
    c.skills.length > 0 ? el("section", { class: "item" }, c.skills.map((s) => setting(`/${s.name}`, `${s.description.length > 130 ? `${s.description.slice(0, 128).trim()}…` : s.description || "No description"} (${s.from})`, toggle(`Skill ${s.name}`, s.on, (on) => save({ skill: { name: s.name, on } }))))) :
      el("p", { class: "note", text: "None found yet." }),
    el("p", { class: "note" }, "To add one, make a folder with a SKILL.md in ", el("code", { text: c.skillsFolder }), "."),
    el("h3", { text: "Tool servers (MCP)" }), el("p", { text: "Connect chats to other programs and services, such as a design tool or an issue tracker." }),
    ...c.servers.map((s) => server(s, save)), addServer(save),
  ];
}

function server(s, save) {
  const { name, keySet, ...value } = s;
  const out = el("div");
  const put = (more) => save({ server: { name, value: { ...value, ...more } } });
  return el("section", { class: "item" }, el("div", { class: "row" }, el("strong", { text: name }), el("span", { class: "path faint grow", text: s.url ?? s.argv.join(" ") }), toggle(`Use ${name}`, s.on, (on) => put({ on }))),
    keySet === false && el("p", { class: "needs", text: `Set the ${s.keyEnv} environment variable to its key, then start VB Harness again.` }),
    s.argv !== null && el("p", { class: "note", text: "A program: an assistant that supports it starts it. Models on your own computer can use only servers with an address." }),
    s.url !== null && setting("What it may do", "Read only: just the tools the server marks as safe to read with.", dropdown(`What ${name} may do`, [["read", "Read only"], ["all", "Everything"]], s.tools, async (tools) => {
      if (tools === "all" && !await confirmed(`Allow every tool of ${name}?`, "Models could then also change or send things through it, without asking you each time.", "Allow", true)) return;
      await put({ tools });
    })), el("div", { class: "row" }, s.url !== null && button("Try it", async () => {
      const { tools } = await post("/api/connections/test", { name });
      out.replaceChildren(el("p", { class: "good", text: tools.length === 0 ? "It answers, but has no tools that only read." : `It answers. ${tools.length} tools: ${tools.map((t) => t.name).join(", ")}` }));
    }), button("Remove", async () => { if (await confirmed(`Remove ${name}?`, "Only the entry here is removed.", "Remove", true)) await save({ server: { name, value: null } }); }, { quiet: true })), out);
}

function addServer(save) {
  const field = (label, placeholder) => el("input", { class: "input grow", placeholder, spellcheck: "false", "aria-label": label });
  const [name, where, key] = [field("Name", "Name, such as tickets"), field("Address or program", "https://example.com/mcp"), field("Name of the key's variable", "Name of the key's variable (optional)")];
  let kind = "url";
  const pick = el("div");
  const draw = () => {
    where.placeholder = kind === "url" ? "https://example.com/mcp" : "npx -y some-mcp-server";
    pick.replaceChildren(choices("Kind", [["url", "An address", "Works with every model."], ["argv", "A program", "Works with assistants that support it."]], kind, (k) => {
      kind = k;
      draw();
    }));
  };
  draw();
  return el("details", { class: "item" }, el("summary", {}, icon("right"), "Add a tool server"), pick, el("div", { class: "row" }, name, where), el("div", { class: "row" }, key, button("Add", async () => {
    const text = where.value.trim();
    if (kind === "argv" && !await confirmed("Let assistants start this program?", `${text}\n\nIt runs with your rights and every tool of it may be used. Add only programs you trust.`, "Add it", true)) return;
    await save({ server: { name: name.value.trim(), value: { ...(kind === "url" ? { url: text, tools: "read" } : { argv: text.split(/\s+/), tools: "all" }), ...(key.value.trim() ? { keyEnv: key.value.trim() } : {}) } } });
  }, { primary: true })), el("p", { class: "note", text: "Never paste a key here: put it in an environment variable and give that variable's name." }));
}
