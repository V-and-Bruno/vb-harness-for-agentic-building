// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

import { app, get, go, loadState, post } from "./api.js";
import { button, choices, confirmed, copyButton, dialog, dropdown, el, icon, problem, tabbed, working } from "./dom.js";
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
    ...all.map((a) => assistant(a, change, again)),
    el("div", { class: "row" }, button("Look again", again, { quiet: true, icon: "again" })),
    el("p", { class: "note", text: "You sign in with each tool itself, in a terminal. VB Harness never sees your password or key. What you send goes to that tool's company, and counts toward your plan." }),
  ];
}

function installAssistant(a, again) {
  const body = el("div", { class: "stack" },
    el("p", { text: `Install ${a.label} on this computer? VB Harness will run:` }),
    el("div", { class: "row command" }, el("code", { class: "grow", text: a.install }), copyButton(a.install)),
    el("p", { class: "note", text: "You will still sign in to your own account afterwards." }),
  );
  const guide = el("a", { class: "btn quiet", href: a.site, target: "_blank", rel: "noopener noreferrer" }, icon("external"), "Install guide");
  const goInstall = button("Install", async () => {
    body.replaceChildren(working(`Installing ${a.label}… this can take a minute.`));
    box.actions.replaceChildren();
    try {
      const r = await post("/api/assistants/install", { id: a.id, confirm: true });
      if (r.ok && r.installed) {
        box.close();
        await loadState();
        await again();
        return;
      }
      if (r.ok) {
        body.replaceChildren(
          el("p", { text: `${a.label} finished installing, but VB Harness could not find it on your PATH yet.` }),
          el("p", { class: "note", text: "Restart VB Harness (or add npm's global bin folder to PATH), then click Look again." }),
          ...(r.output ? [el("pre", { text: r.output })] : []),
        );
        box.actions.replaceChildren(guide, button("Close", () => box.close(), { primary: true }));
        return;
      }
      body.replaceChildren(
        problem(`Could not install ${a.label} automatically.`),
        ...(r.output ? [el("pre", { text: r.output })] : []),
        el("p", { class: "note", text: "You can install it yourself using the guide below, then click Look again." }),
      );
      box.actions.replaceChildren(guide, button("Close", () => box.close(), { primary: true }));
    } catch (e) {
      body.replaceChildren(problem(e.message));
      box.actions.replaceChildren(guide, button("Close", () => box.close(), { primary: true }));
    }
  }, { icon: "download", primary: true });
  const box = dialog(`Install ${a.label}`, body, [guide, button("Cancel", () => box.close()), goInstall]);
}

function assistant(a, change, again) {
  const state = a.connected ? "connected" : !a.installed ? "not installed" : a.signedIn === false ? "not signed in" : "ready";
  const head = el("div", { class: "row" }, el("strong", { class: "assistant-name", text: a.label }), el("span", { class: a.connected ? "good" : "faint", text: state }), el("span", { class: "grow" }),
    a.connected ? button("Disconnect", () => change("disconnect", { id: a.id }), { quiet: true }) : a.installed ? button("Connect", () => change("connect", { id: a.id }), { primary: a.signedIn !== false }) :
      a.install ? button("Install", () => installAssistant(a, again), { icon: "download" }) :
        el("a", { class: "btn", href: a.site, target: "_blank", rel: "noopener noreferrer" }, icon("external"), "Install it"));
  const signIn = a.installed && a.signedIn === false && el("div", { class: "row" }, el("span", { text: "Sign in first. In a terminal, run" }), el("code", { text: a.signIn }), copyButton(a.signIn));
  if (!a.connected) return el("section", { class: "item" }, head, signIn);
  const custom = el("input", { class: "input", placeholder: "Another model's name", spellcheck: "false", "aria-label": "Another model's name" });
  const known = a.models.some((m) => m.id === a.model);
  return el("section", { class: "item" }, head, signIn, limitGraph(a.id),
    setting("Model", "Which of its models to use by default.", dropdown(`Model of ${a.label}`, [...a.models.map((m) => [m.id, m.label]), ...(known ? [] : [[a.model, a.model]])], a.model, (model) => change("connect", { id: a.id, model }))),
    el("details", {}, el("summary", {}, icon("right"), "Use another model by name"), el("div", { class: "row" }, custom, button("Use", () => change("connect", { id: a.id, model: custom.value.trim() })))),
    setting("Other models may ask it", "Up to 4 questions in one reply. Each one counts toward your plan.", toggle(`Other models may ask ${a.label}`, a.helper, (helper) => change("connect", { id: a.id, helper }))),
    !a.builds && setting("Plans and reviews builds", a.plans ? "Plans and reviews while your local model writes the code." : "Recommended with a small local model: lets this assistant plan and review while your local model writes the code.",
      a.plans ? el("div", { class: "row" }, el("span", { class: "tag", text: "in use" }), button("Stop", async () => {
        await post("/api/settings", { second: null });
        await loadState();
        await again();
      }, { quiet: true })) : button("Use for planning", async () => {
        await post("/api/settings", { second: a.id });
        await loadState();
        await again();
      })),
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
  return tabbed("Skills and tools", [["Writing", () => [
    el("section", { class: "item" },
      setting("Suggest what comes next", c.canSuggest ? "Grey words appear while you write; press Tab to take them. Only a model on this computer makes them, never an assistant or an online one." : "Needs a model that runs on this computer. Open Models to add one.",
        c.canSuggest && toggle("Suggest what comes next", c.chat.suggest, (suggest) => save({ chat: { suggest } })))),
    el("section", { class: "item" },
      setting("Shorten by itself", "The older part becomes a summary, so the model keeps up. You can always do it by hand with /compact.", toggle("Shorten by itself", c.chat.autoCompact, (autoCompact) => save({ chat: { autoCompact } }))),
      c.chat.autoCompact && setting("When", "How full the model's memory may get first.", dropdown("When to shorten", [50, 60, 70, 80, 90, 95].map((n) => [n, `At ${n}%`]), c.chat.compactAt, (compactAt) => save({ chat: { compactAt } })))),
  ]], ["Helpers", () => [
    el("p", { text: "In a chat, and in Build with Agent on, a model can ask these for help. Questions in one reply run at the same time." }),
    el("section", { class: "item" }, c.profiles.map((p) => setting(p.model, p.assistant ? "Counts toward your plan" : p.name, toggle(`Others may ask ${p.name}`, c.helpers.includes(p.name), (on) => save({ helpers: on ? [...c.helpers, p.name] : c.helpers.filter((n) => n !== p.name) }))))),
  ]], ["Skills", () => skillsPanel(c, save)], ["Tool servers", () => serversPanel(c, save)]]);
}

function unquoteYaml(value) {
  if (value.startsWith('"') && value.endsWith('"') && value.length >= 2) return value.slice(1, -1).replace(/\\(["\\])/g, "$1");
  if (value.startsWith("'") && value.endsWith("'") && value.length >= 2) return value.slice(1, -1).replace(/''/g, "'");
  return value;
}

function parseImportedSkill(raw, filename) {
  const head = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(raw);
  const meta = {};
  if (head) {
    let key = "";
    for (const line of head[1].split(/\r?\n/)) {
      const m = /^([\w-]+):\s*(.*)$/.exec(line);
      if (m) meta[(key = m[1])] = /^[>|][-+]?$/.test(m[2]) ? "" : unquoteYaml(m[2]);
      else if (key && /^\s+\S/.test(line)) meta[key] = `${meta[key] ?? ""} ${line.trim()}`.trim();
    }
  }
  const stem = (filename || "").replace(/\.[^.]+$/, "");
  const fallbackName = /^skill$/i.test(stem) ? "" : stem;
  return {
    name: (meta.name || fallbackName).trim().toLowerCase().replace(/^\/+/, "").replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 64),
    description: (meta.description || "").slice(0, 400),
    body: raw.replace(/^\uFEFF?---\r?\n[\s\S]*?\r?\n---\r?\n?/, "").trim(),
  };
}

function skillsPanel(c, save) {
  const editorInner = el("div", { class: "skill-drawer-inner" });
  const editorSlot = el("div", { class: "skill-drawer" }, editorInner);
  let closeTimer = null;
  const showDrawer = (node) => {
    if (closeTimer !== null) {
      clearTimeout(closeTimer);
      closeTimer = null;
    }
    editorInner.replaceChildren(node);
    editorSlot.classList.remove("open");
    requestAnimationFrame(() => editorSlot.classList.add("open"));
  };
  const closeDrawer = () => {
    editorSlot.classList.remove("open");
    if (closeTimer !== null) clearTimeout(closeTimer);
    closeTimer = setTimeout(() => {
      closeTimer = null;
      if (!editorSlot.classList.contains("open")) editorInner.replaceChildren();
    }, 220);
  };
  const openEditor = (initial = null) => {
    const editing = Boolean(initial?.editing);
    const keepOn = editing ? initial.on === true : true;
    const nameIn = el("input", { class: "input", value: initial?.name ?? "", placeholder: "Short name, such as review", spellcheck: "false", "aria-label": "Skill name", disabled: editing });
    const descIn = el("input", { class: "input", value: initial?.description ?? "", placeholder: "When to use it, e.g. Check my writing before I send it", "aria-label": "When to use this skill" });
    const bodyIn = el("textarea", { class: "input skill-body", rows: "6", placeholder: "Write what you want the model to do, in plain words.", "aria-label": "Skill instructions" });
    bodyIn.value = initial?.body ?? "";
    const preview = el("small", { class: "note" });
    const syncPreview = () => {
      const slug = nameIn.value.trim().toLowerCase().replace(/^\/+/, "").replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 64);
      preview.textContent = slug ? `Start any message with /${slug} to use it.` : "Letters, numbers, and dashes.";
    };
    nameIn.addEventListener("input", syncPreview);
    syncPreview();
    const warning = initial?.sourceUrl
      ? el("div", { class: "skill-warn" },
        el("div", { class: "skill-warn-head" }, icon("alert"), el("strong", { text: "Review before saving" })),
        el("p", { class: "note", text: `Downloaded from ${initial.sourceUrl}. Read the instructions below carefully before saving. Untrusted skills can tell a model to do things you did not ask for.` }))
      : null;
    showDrawer(el("section", { class: "item" },
      el("strong", { text: editing ? `Edit /${initial.name}` : initial?.sourceUrl ? "Review GitHub skill" : "New skill" }),
      warning,
      el("label", { class: "stack" }, el("small", { text: "Name" }), nameIn, preview),
      el("label", { class: "stack" }, el("small", { text: "When to use it" }), descIn),
      el("label", { class: "stack" }, el("small", { text: "Instructions" }), bodyIn),
      el("div", { class: "row" },
        button(editing ? "Save changes" : "Save skill", () => save({ createSkill: { name: nameIn.value, description: descIn.value, body: bodyIn.value, on: keepOn } }), { primary: true }),
        button("Cancel", closeDrawer, { quiet: true }))));
    (editing ? descIn : nameIn).focus();
  };
  const openGitHubImport = () => {
    const urlIn = el("input", { class: "input grow", placeholder: "owner/repo or https://github.com/owner/repo/blob/main/SKILL.md", spellcheck: "false", "aria-label": "GitHub skill URL or owner/repo" });
    const status = el("div");
    let fetchSeq = 0;
    let fetching = false;
    const fetchBtn = button("Fetch", () => submit(), { primary: true });
    const fetchOne = async (targetUrl) => {
      const seq = ++fetchSeq;
      fetching = true;
      fetchBtn.disabled = true;
      urlIn.disabled = true;
      status.replaceChildren(working("Fetching from GitHub…"));
      try {
        const res = await post("/api/connections/skills/github", { url: targetUrl });
        if (seq !== fetchSeq || !status.isConnected) return;
        if (res.kind === "skill") {
          openEditor(res.skill);
          return;
        }
        status.replaceChildren(el("div", { class: "stack" },
          el("p", { class: "note", text: `Found ${res.items.length} skills in ${res.repo}. Pick one to review before saving:` }),
          el("div", { class: "item" }, res.items.map((item) =>
            setting(`/${item.name}`, item.path, button("Review", () => fetchOne(item.url), { quiet: true }))))));
      } catch (e) {
        if (seq === fetchSeq && status.isConnected) status.replaceChildren(problem(e.message));
      } finally {
        if (seq === fetchSeq) {
          fetching = false;
          fetchBtn.disabled = false;
          urlIn.disabled = false;
        }
      }
    };
    const submit = () => {
      if (fetching) return;
      const value = urlIn.value.trim();
      if (!value) {
        status.replaceChildren(problem("Paste a GitHub link or owner/repo first."));
        return;
      }
      return fetchOne(value);
    };
    urlIn.addEventListener("keydown", (ev) => {
      if (ev.key === "Enter") {
        ev.preventDefault();
        submit();
      }
    });
    showDrawer(el("section", { class: "item" },
      el("strong", { text: "Import from GitHub" }),
      el("div", { class: "skill-warn" },
        el("div", { class: "skill-warn-head" }, icon("alert"), el("strong", { text: "Only import skills from people you trust" })),
        el("p", { class: "note", text: "You are downloading instructions from outside VB Harness. A malicious skill can tell a model to take actions or share information you did not intend. You will see the full text to review before anything is saved." })),
      el("div", { class: "row" },
        urlIn,
        fetchBtn,
        button("Cancel", () => {
          fetchSeq += 1;
          closeDrawer();
        }, { quiet: true })),
      status));
    urlIn.focus();
  };
  const fileIn = el("input", { type: "file", accept: ".md,.txt,text/markdown,text/plain", hidden: true });
  const importFile = async (file) => {
    if (!file) return;
    try {
      openEditor(parseImportedSkill(await file.text(), file.name));
    } catch {
      showDrawer(el("p", { class: "needs", text: "Could not read that file. Try a plain .md or .txt file." }));
    }
  };
  fileIn.addEventListener("change", () => {
    const file = fileIn.files?.[0];
    fileIn.value = "";
    void importFile(file);
  });
  const sourceOf = (s) => (s.from === "skills" ? "saved in VB Harness" : s.from);
  const rowOf = (s) => {
    const desc = s.description.length > 130 ? `${s.description.slice(0, 128).trim()}…` : s.description || "No description";
    const controls = el("div", { class: "row skill-actions" },
      s.editable && button("Edit", async () => {
        const detail = await get(`/api/connections/skills/${encodeURIComponent(s.name)}`);
        openEditor({ ...detail, on: s.on, editing: true });
      }, { quiet: true }),
      s.editable && button("Remove", async () => {
        if (await confirmed(`Remove /${s.name}?`, "This deletes the skill you created in VB Harness.", "Remove", true)) await save({ deleteSkill: s.name });
      }, { quiet: true }),
      toggle(`Skill ${s.name}`, s.on, (on) => save({ skill: { name: s.name, on } })));
    return setting(`/${s.name}`, `${desc} (${sourceOf(s)})`, controls);
  };
  const listWrap = c.skills.length > 0
    ? el("section", { class: "item" }, c.skills.map(rowOf))
    : el("p", { class: "note", text: "No skills yet. Click New skill to write one in plain words, import a .md file, or import from GitHub." });
  const dropZone = el("div", { class: "stack skill-drop" },
    el("p", { text: "Instructions for one kind of work. A model reads one when your request fits it, or when you start a message with its name, such as /review. You can also drop a .md file anywhere here." }),
    el("div", { class: "row" },
      button("New skill", () => openEditor(), { primary: true }),
      button("Import a file", () => fileIn.click(), { quiet: true }),
      button("Import from GitHub", openGitHubImport, { icon: "download", quiet: true }),
      fileIn),
    editorSlot,
    listWrap);
  dropZone.addEventListener("dragover", (ev) => {
    if (ev.dataTransfer?.types?.includes("Files")) {
      ev.preventDefault();
      dropZone.classList.add("over");
    }
  });
  dropZone.addEventListener("dragleave", (ev) => {
    if (!(ev.relatedTarget instanceof Node) || !dropZone.contains(ev.relatedTarget)) dropZone.classList.remove("over");
  });
  dropZone.addEventListener("drop", (ev) => {
    dropZone.classList.remove("over");
    const file = ev.dataTransfer?.files?.[0];
    if (!file) return;
    ev.preventDefault();
    void importFile(file);
  });
  return [dropZone];
}

const FIGMA_GUIDE = "https://github.com/V-and-Bruno/vb-harness-for-agentic-building/blob/main/docs/connect-figma.md";

function serversPanel(c, save) {
  const hasFigma = c.servers.some((s) => s.name.toLowerCase() === "figma" || String(s.url ?? "").includes("3845/mcp") || String(s.url ?? "").includes("mcp.figma.com"));
  const quickFigma = !hasFigma && el("section", { class: "item" },
    setting("Figma Desktop", "Connect Figma's local MCP server (Read only by default; switch to Everything to let models edit Figma).",
      el("div", { class: "row" },
        button("Connect Figma Desktop", () => save({ server: { name: "figma", value: { url: "http://127.0.0.1:3845/mcp", tools: "read", on: true } } }), { primary: true }),
        el("a", { class: "btn quiet", href: FIGMA_GUIDE, target: "_blank", rel: "noopener noreferrer", text: "Figma guide" }),
      )));
  return [
    el("p", { text: "Give models extra tools, such as Figma or your ticket tracker. Start in Read only mode; switch to Everything only when you want models to make changes." }),
    quickFigma,
    el("a", { class: "btn quiet", href: FIGMA_GUIDE, target: "_blank", rel: "noopener noreferrer", text: "Figma guide" }),
    ...c.servers.map((s) => server(s, save)),
    addServer(save),
  ].filter(Boolean);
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
      out.replaceChildren(working("Connecting…"));
      try {
        const { tools, total } = await post("/api/connections/test", { name });
        const msg = tools.length > 0
          ? `Connected. ${tools.length} tools: ${tools.map((t) => t.name).join(", ")}`
          : total > 0
            ? `Connected (${total} tools found), but none are marked read-only. Switch "What it may do" above to Everything to use them.`
            : "Connected, but this server advertised no tools.";
        out.replaceChildren(el("p", { class: tools.length > 0 ? "good" : "note", text: msg }));
      } catch (e) {
        out.replaceChildren(problem(e.message));
      }
    }), button("Remove", async () => { if (await confirmed(`Remove ${name}?`, "Only the entry here is removed.", "Remove", true)) await save({ server: { name, value: null } }); }, { quiet: true })), out);
}

function splitArgv(input) {
  const args = [];
  let cur = "";
  let quote = null;
  let inToken = false;
  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i];
    if (quote) {
      if (ch === quote) quote = null;
      else cur += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      inToken = true;
    } else if (/\s/.test(ch)) {
      if (inToken) {
        args.push(cur);
        cur = "";
        inToken = false;
      }
    } else {
      cur += ch;
      inToken = true;
    }
  }
  if (quote) return null;
  if (inToken) args.push(cur);
  return args;
}

function addServer(save) {
  const field = (label, placeholder) => el("input", { class: "input grow", placeholder, spellcheck: "false", "aria-label": label });
  const [name, where, key] = [field("Name", "Name, such as tickets"), field("Address or program", "https://example.com/mcp"), field("Name of the key's variable", "Name of the key's variable (optional)")];
  const note = el("div");
  let kind = "url";
  const pick = el("div");
  const draw = (refocus = false) => {
    where.placeholder = kind === "url" ? "https://example.com/mcp" : "npx -y some-mcp-server";
    const group = choices("Kind", [["url", "An address", "Works with every model."], ["argv", "A program", "Works with assistants that support it."]], kind, (k) => {
      kind = k;
      draw(true);
    });
    pick.replaceChildren(group);
    if (refocus) group.querySelector('[role="radio"][aria-checked="true"]')?.focus();
  };
  draw();
  return el("details", { class: "item" }, el("summary", {}, icon("right"), "Add a tool server"), pick, el("div", { class: "row" }, name, where), el("div", { class: "row" }, key, button("Add", async () => {
    const serverName = name.value.trim();
    const text = where.value.trim();
    if (!serverName || !text) {
      note.replaceChildren(problem("Enter both a name and an address or program."));
      return;
    }
    const argv = kind === "argv" ? splitArgv(text) : null;
    if (kind === "argv" && (!argv || argv.length === 0)) {
      note.replaceChildren(problem("Check the quotes in your program command."));
      return;
    }
    note.replaceChildren();
    if (kind === "argv" && !await confirmed("Let assistants start this program?", `${text}\n\nIt runs with your rights and every tool of it may be used. Add only programs you trust.`, "Add it", true)) return;
    await save({ server: { name: serverName, value: { ...(kind === "url" ? { url: text, tools: "read" } : { argv, tools: "all" }), ...(key.value.trim() ? { keyEnv: key.value.trim() } : {}) } } });
  }, { primary: true })), note, el("p", { class: "note", text: "Never paste a key here: put it in an environment variable and give that variable's name." }));
}
