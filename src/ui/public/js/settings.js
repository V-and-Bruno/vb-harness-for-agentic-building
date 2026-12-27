// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

import { REMOTE, app, assistantNames, banner, get, go, loadState, post, probed } from "./api.js";
import { appearanceTab } from "./appearance.js";
import { careChoices } from "./build.js";
import { assistantsTab, toolsTab } from "./connections.js";
import { MOD, enterSends, project } from "./composer.js";
import { $, button, choices, confirmed, copy, copyButton, dialog, dropdown, el, icon, problem, remember, remembered, working } from "./dom.js";
import { progressTab } from "./progress.js";
import { projectsTab } from "./projects.js";
import { importTab } from "./import.js";

export const TABS = [["models", "Models", "chip"], ["assistants", "Assistants", "people"], ["tools", "Skills and tools", "plug"], ["projects", "Projects", "folder"], ["import", "Import chats", "chat"], ["builds", "Building", "build"], ["progress", "Progress", "trophy"], ["look", "Look", "palette"], ["phone", "Phone", "phone"], ["help", "Check and help", "help"], ["config", "Advanced", "sliders"]];
const ON_PHONE = ["help"];
const link = (href, text) => el("a", { href, text, target: "_blank", rel: "noopener noreferrer" });
let shown = null;
let leave = () => {};

/** @param back how to leave Settings; kept until the next call that gives one */
export async function drawSettings(tab, back = leave) {
  leave = back;
  shown = REMOTE ? "help" : tab ?? shown ?? "models";
  const mine = shown;
  $("side-settings").replaceChildren(el("button", { type: "button", class: "row-btn", onclick: () => leave() }, icon("back"), el("span", { class: "path", text: "Back" })), el("div", { class: "heading", text: "Settings" }),
    ...TABS.filter(([id]) => !REMOTE || ON_PHONE.includes(id)).map(([id, name, sign]) => el("button", { type: "button", class: "row-btn", "aria-current": id === shown ? "page" : null, onclick: () => {
      document.body.classList.remove("side-open");
      return drawSettings(id);
    } }, icon(sign), el("span", { class: "path", text: name }))),
    app.state.version && el("span", { class: "grow" }),
    app.state.version && el("button", { type: "button", class: "row-btn faint", title: "Version and updates", onclick: () => drawSettings("help") }, el("span", { class: "path", text: `VB Harness v${app.state.version}` })));
  const old = $("view").querySelector(".settings");
  const body = el("div", { class: "stack" }, working("Loading"));
  const page = el("div", { class: "settings" }, el("h2", { text: TABS.find(([id]) => id === shown)[1] }), body);
  const show = () => $("view").replaceChildren(page);
  const again = () => drawSettings(mine);
  if (old?.dataset.tab !== shown) show(); // drawn again after a change: the old one stays until the new one is ready
  page.dataset.tab = shown;
  let parts;
  try {
    parts = await { models: modelsTab, assistants: assistantsTab, tools: toolsTab, progress: progressTab, projects: projectsTab, import: importTab, builds: buildsTab, look: appearanceTab, phone: phoneTab, help: helpTab, config: configTab }[shown](again);
  } catch (e) {
    parts = [problem(e.message)];
  }
  if (shown !== mine || !(page.isConnected || old?.isConnected)) return;
  body.replaceChildren(...parts.flat().filter(Boolean));
  if (!page.isConnected) {
    const { scrollTop } = $("view");
    show();
    $("view").scrollTop = scrollTop;
  }
}

// --- models ---

/** @returns the model programs that serve a model now, and one that is installed but does not */
export async function whatRuns() {
  const all = await get("/api/providers");
  return { all, up: all.filter((p) => p.up && p.models.length > 0), installed: all.find((p) => p.cli) };
}

/** A button that chooses a model; what it can do is then measured in the background. */
export function useButton(model, after, label = "Use") {
  return button(label, async () => {
    await post("/api/providers/use", { ...model, async: true });
    await loadState();
    go("model");
    await after();
  }, { primary: label === "Use", title: label === "Use" ? "Use this model for everything" : "Use this model to plan and to review" });
}

async function modelsTab(again) {
  const [{ all }, s] = await Promise.all([whatRuns(), get("/api/settings")]);
  const check = el("div");
  const named = (p) => app.state.assistants?.find((a) => a.profile === p.profile)?.label;
  const showCheck = (p) => check.replaceChildren(...(p?.status === "probing" ? [working("Finding out what this model can do…")] : p?.status === "error" ? [problem(`${p.model} could not be checked: ${p.error}`)] :
    p?.summary ? [el("p", { class: "note", text: `${p.model}: ${p.summary}` })] : []));
  void probed().then(showCheck, () => {});
  if (app.state.probe) showCheck(app.state.probe);
  const inUse = (s.profiles ?? []).find((p) => p.profile === s.first);
  const use = (more) => (model) => el("div", { class: "row" }, el("span", { class: "path grow", text: model, title: model }), model === inUse?.model && el("span", { class: "tag", text: "in use" }),
    s.configured && useButton({ ...more, model, as: "second" }, again, "Plan with it"), useButton({ ...more, model }, again));
  return [
    el("section", { class: "item" }, el("h3", { text: "In use" }), inUse ? el("p", {}, el("strong", { text: named(inUse) ?? inUse.model }), el("span", { class: "faint", text: named(inUse) ? " assistant" : ` ${inUse.baseUrl}` })) : el("p", { text: "None yet. Choose one below." }), check,
      s.configured && s.profiles.length > 1 && el("div", { class: "setting" }, el("span", {}, "Plans and reviews with", el("small", { text: "A stronger model here can help with larger requests." })), second(s, again))),
    el("section", { class: "item" }, el("div", { class: "row" }, el("span", { class: "grow" }, el("strong", { text: "Your own plans" }), el("span", { class: "note", text: ` ${assistantNames("conjunction")}, through their own tools` })), button("Open Assistants", () => go("settings", "assistants"), { icon: "people" }))),
    el("div", { class: "row" }, el("h3", { text: "On this computer" }), el("span", { class: "grow" }), button("Look again", again, { quiet: true })),
    ...all.map((p) => provider(p, use, again)),
    !all.some((p) => p.up || p.cli) && el("section", { class: "item" }, el("p", { text: "Nothing found. Install one of these programs, start a model in it, and click Look again." }),
      el("div", { class: "row" }, link("https://lmstudio.ai/", "LM Studio (easiest)"), link("https://ollama.com/download", "Ollama")), el("p", {}, link("https://www.youtube.com/watch?v=396Xg5ZSL80", "Video: set up LM Studio"))),
    otherServer(use),
    s.figma && figma(s.figma),
  ];
}

/** Connecting Figma: what to do now, in order. The token goes into the computer's own settings, never into this page. */
function figma({ env, set }) {
  const windows = navigator.userAgent.includes("Windows");
  const steps = [
    el("li", {}, "Make a token: in Figma, click your name at the top left, then Settings, Security, Generate new token. Allow it to read file content and nothing else, and copy it. ", link("https://www.figma.com/settings", "Open Figma settings")),
    ...(windows ? [el("li", {}, "Press the Windows key, type ", el("strong", { text: "environment variables" }), " and open ", el("strong", { text: "Edit environment variables for your account" }), "."),
      el("li", {}, "Click New. Name: ", el("code", { text: env }), " ", copyButton(env), " Value: paste the token. Click OK twice.")] :
      [el("li", {}, "Set the environment variable ", el("code", { text: env }), " ", copyButton(env), " to that token, in the file your terminal reads when it starts.")]),
    el("li", { text: "Close VB Harness completely and start it again." }),
  ];
  return el("section", { class: "item" }, el("div", { class: "row" }, el("h3", { text: "Figma" }), el("span", { class: "grow" }), el("span", { class: set ? "good" : "faint", text: set ? "token found" : "not connected" })),
    set ? el("p", { class: "note", text: "Paste a link to a frame into a message, and the model reads the design. In Figma: right-click the frame, Copy/Paste as, Copy link to selection." }) :
      el("details", {}, el("summary", {}, icon("right"), "Connect Figma, so models can read your designs"), el("ol", {}, steps), el("p", { class: "note", text: "Never paste the token into a chat or into this page." })));
}

function second(s, again) {
  return dropdown("Plans and reviews with", [["", "The same model"], ...s.profiles.filter((p) => p.profile !== s.first).map((p) => [p.profile, app.state.assistants?.find((a) => a.profile === p.profile)?.label ?? p.model])], s.second ?? "", async (value) => {
    await post("/api/settings", { second: value || null });
    await loadState();
    await again();
  });
}

function provider(p, use, again) {
  if (!p.up && !p.cli) return null;
  const out = el("div");
  const act = async (action, model) => {
    out.replaceChildren(working("Working… this can take a while."));
    try {
      const r = await post("/api/providers/action", { kind: p.kind, action, model });
      if (!r.ok) throw new Error(r.output || "That did not work.");
      return r;
    } finally {
      out.replaceChildren();
    }
  };
  const name = el("input", { class: "input grow", placeholder: "name:tag", spellcheck: "false", "aria-label": "Model to download" });
  return el("section", { class: "item" }, el("div", { class: "row" }, el("strong", { text: p.label }), el("span", { class: "faint", text: p.up ? (p.models.length > 0 ? "running" : "running, but no model is loaded") : "installed, not running" }), el("span", { class: "grow" }),
    p.kind === "lmstudio" && !p.up && button("Start", async () => {
      await act("server_start");
      await again();
    }, { primary: true }),
    p.kind === "lmstudio" && p.up && button("Free the memory", async () => {
      await act("unload_all");
      await again();
    }, { quiet: true, title: "Unload every model" })),
  p.models.map(use({ kind: p.kind, baseUrl: p.baseUrl })),
  p.kind === "lmstudio" && p.up && el("div", { class: "row" }, button("Load a downloaded model", async () => {
    const { models } = await act("ls");
    out.replaceChildren(...(models.length === 0 ? [el("p", { text: "None yet. Download one in LM Studio first." })] : models.map((m) => el("div", { class: "row" }, el("span", { class: "path grow", text: m }), button("Load", async () => {
      await act("unload_all").catch(() => {}); // two models rarely fit in memory
      await act("load", m);
      await again();
    })))));
  })),
  p.kind === "ollama" && p.cli && el("div", { class: "row" }, name, button("Download", async () => {
    await act("pull", name.value.trim());
    await again();
  })), out);
}

function otherServer(use) {
  const url = el("input", { class: "input grow", placeholder: "http://127.0.0.1:8080/v1", spellcheck: "false", "aria-label": "Address" });
  const key = el("input", { class: "input", placeholder: "Name of the key's variable (optional)", spellcheck: "false", "aria-label": "Name of the environment variable with the key" });
  const found = el("div");
  const look = button("Connect", async () => {
    const more = { baseUrl: url.value.trim() || url.placeholder, keyEnv: key.value.trim() };
    const p = await post("/api/providers/custom", more);
    if (!p.up) throw new Error(p.error ?? "No answer from there.");
    found.replaceChildren(...p.models.map(use({ kind: "custom", ...more })));
  });
  return el("details", { class: "item" }, el("summary", {}, icon("right"), "Another server"), el("div", { class: "row" }, url, key, look), found,
    el("p", { class: "note", text: "Any OpenAI-compatible server. Never paste a key here: put it in an environment variable and give that variable's name." }));
}

// --- building ---

async function buildsTab(again) {
  const s = await get("/api/settings");
  const save = async (change) => {
    await post("/api/settings", change);
    await again();
  };
  return [
    s.configured ? [el("h3", { text: "How careful" }), careChoices(again), el("h3", { text: "How it works" }), choices("How it works", [["pipeline", "Step by step", "One clear answer per step. Fast, and best for small models.", "list"],
      ["agent", "Agent", "The model reads, edits and runs checks by itself. Slower and more thorough; you can send it notes.", "terminal"]], s.runMode, (runMode) => save({ runMode }))] : el("p", { text: "Connect a model first." }),
    el("h3", { text: "Sending a message" }), choices("Sending", [["1", "Enter", "Shift+Enter makes a new line."], ["0", `${MOD}+Enter`, "Enter makes a new line."]], enterSends() ? "1" : "0", (v) => {
      remember("enterSends", v);
      return again();
    }),
  ];
}

// --- phone (LAN mode) ---

const codeLine = (s) => s.locked ? "locked after wrong codes: make a new one" : s.codeSecondsLeft > 0 ? `code ${s.code}, for ${Math.ceil(s.codeSecondsLeft / 60)} more min` : "the code has expired: make a new one";
const lan = async (action, body) => {
  await post(`/api/lan/${action}`, body);
  await syncLan();
};

async function phoneTab(again) {
  const s = await get("/api/lan");
  const then = (action, body) => async () => {
    await lan(action, body?.());
    await again();
  };
  const about = el("p", { text: "Chat and start builds from your phone, on the same Wi-Fi. Settings, projects and code stay on this computer." });
  if (s.on) {
    return [about, el("section", { class: "item" }, el("p", {}, "On your phone, open ", el("strong", { text: s.url }), ` and type the ${codeLine(s)}.`), el("p", { class: "note", text: `${s.devices} connected` }),
      el("div", { class: "row" }, button("Copy the address", (b) => copy(s.url, b)), button("New code", then("code")), button("Stop sharing", then("stop"), { class: "btn danger" })))];
  }
  const networks = (s.interfaces ?? []).map((i) => [i.ip ?? i, i.label ?? i.ip ?? i]);
  let ip = networks[0]?.[0];
  const which = el("span");
  const drawIp = () => which.replaceChildren(dropdown("Network", networks, ip, (value) => {
    ip = value;
    drawIp();
  }));
  drawIp();
  return [about, el("div", { class: "row" }, networks.length > 1 && which, button("Share on this Wi-Fi", then("start", () => ip ? { ip } : {}), { primary: true })),
    el("p", { class: "note", text: "Only on a network you trust, such as at home: what is sent is not encrypted." })];
}

/** The line at the top while phones can connect. */
export async function syncLan() {
  if (REMOTE) return;
  const s = await get("/api/lan").catch(() => null);
  if (s?.on) banner(`Phones can connect: ${s.url} · ${codeLine(s)}`, button("Stop sharing", () => lan("stop")));
  else if ($("banner").textContent.startsWith("Phones")) banner(null);
}

const updateActionLabel = (u) => (u?.git ? "Update now" : u?.installer ? "Download installer" : "Get it");

/** Update dialog: one-click fast-forward pull for Git copies, direct OS installer for desktop releases, or zip fallback. */
function showUpdate(u) {
  if (u.git) {
    const status = el("div", { class: "stack" });
    const manual = el("details", { class: "note" },
      el("summary", { text: "Or update in a terminal" }),
      el("ol", {},
        el("li", { text: "Close VB Harness." }),
        el("li", {}, "Open a terminal in this folder: ", el("code", { text: u.folder })),
        el("li", {}, "Type this and press Enter: ", el("code", { text: "git pull" }), copyButton("git pull")),
        el("li", { text: "Start VB Harness again." }),
      ),
    );
    const runBtn = button("Update now", async () => {
      runBtn.disabled = true;
      status.replaceChildren(working("Updating VB Harness…"));
      try {
        const res = await post("/api/update", { confirm: true });
        status.replaceChildren(el("p", {
          class: "good",
          text: res.alreadyUpToDate
            ? `Already up to date. Close and reopen VB Harness if it still shows v${u.current}.`
            : `Updated to v${u.latest}. Close and reopen VB Harness to start using it.`,
        }));
        banner(null);
      } catch (e) {
        status.replaceChildren(problem(e.message));
        manual.open = true;
        runBtn.disabled = false;
      }
    }, { primary: true });
    dialog(`Update to v${u.latest}`, el("div", { class: "stack" },
      el("p", { text: `VB Harness will pull v${u.latest} into this folder using git pull --ff-only. Your chats, projects and settings stay as they are.` }),
      status,
      manual,
    ), [link(u.url, "What is new"), runBtn]);
    return;
  }

  if (u.installer) {
    dialog(`Update to v${u.latest}`, el("div", { class: "stack" },
      el("ol", {},
        el("li", {}, "Press ", el("strong", { text: "Download installer" }), " below."),
        el("li", {}, "Open ", el("code", { text: u.installer.name }), " once it finishes downloading."),
      ),
      el("p", { class: "note", text: "Your chats, projects and settings stay as they are." }),
    ), [link(u.url, "What is new"), el("a", { class: "btn primary", href: u.installer.url, target: "_blank", rel: "noopener noreferrer", text: "Download installer" })]);
    return;
  }

  const steps = [["Press ", el("strong", { text: "Download" }), " below, then unzip the file."], ["Close VB Harness."],
    ["Copy everything inside the new folder into this one, and choose ", el("strong", { text: "Replace" }), ": ", el("code", { text: u.folder }), copyButton(u.folder)], ["Start VB Harness again."]];
  dialog(`Get version ${u.latest}`, el("div", {}, el("ol", {}, steps.map((step) => el("li", {}, step))), el("p", { class: "note", text: "Your chats, projects and settings stay as they are." })),
    [link(u.url, "What is new"), el("a", { class: "btn primary", href: u.download, target: "_blank", rel: "noopener noreferrer", text: "Download" })]);
}

let latestUpdate = null;

/** Quietly prompt once if a newer release of VB Harness is out. */
export async function syncUpdate() {
  if (REMOTE) return;
  const u = await get("/api/update").catch(() => null);
  if (u?.latest) latestUpdate = u;
  if (!u?.available || !u.latest || remembered("dismissedUpdate") === u.latest) return;
  if (!$("banner").hidden) return;
  banner(`VB Harness v${u.latest} is available (you have v${u.current}).`,
    button(updateActionLabel(u), () => showUpdate(u), { primary: true }),
    el("a", { class: "btn quiet", href: u.url, target: "_blank", rel: "noopener noreferrer" }, "Release notes"),
    button("Dismiss", () => {
      remember("dismissedUpdate", u.latest);
      banner(null);
    }, { quiet: true }));
}

// --- check, help, advanced ---

async function helpTab() {
  const list = el("div", { class: "checks" });
  const updateBox = el("div", { class: "update-slot" });
  const alt = MOD === "Cmd" ? "Option" : "Alt";
  const versionInfo = [app.state.version && `VB Harness v${app.state.version}`, app.state.runtime?.node && `Node ${app.state.runtime.node}`, app.state.runtime?.platform].filter(Boolean).join(" · ");
  const utilRow = el("div", { class: "row util-actions" });
  const renderUpdate = (u) => {
    utilRow.classList.toggle("dimmed", Boolean(u?.available));
    if (!u || !u.latest) {
      updateBox.replaceChildren(el("p", { class: "note", text: "Could not check for updates right now (offline or GitHub unreachable)." }));
    } else if (u.available) {
      updateBox.replaceChildren(el("div", { class: "update-callout" },
        el("p", { class: "update-head" }, el("strong", { text: `Update available: v${u.latest}` }), el("span", { class: "note", text: `(you have v${u.current})` })),
        el("div", { class: "row update-actions" }, button(updateActionLabel(u), () => showUpdate(u), { primary: true }), link(u.url, "Release notes"))));
    } else {
      updateBox.replaceChildren(el("p", { class: "good", text: `You are on the latest version (v${u.current}).` }));
    }
  };
  const checkUpdate = button("Check for updates", async () => {
    updateBox.replaceChildren(working("Checking for updates…"));
    const u = await get("/api/update?refresh=1").catch(() => null);
    if (u?.latest) latestUpdate = u;
    renderUpdate(u);
  });
  utilRow.append(...[versionInfo && button("Copy", (b) => copy(versionInfo, b), { icon: "copy", "aria-label": "Copy version info" }), !REMOTE && checkUpdate].filter(Boolean));
  if (!REMOTE && latestUpdate?.available) renderUpdate(latestUpdate);
  const check = button("Check my setup", async () => {
    list.replaceChildren(working("Checking…"));
    const p = project()?.name;
    const { checks, ready } = await get(`/api/doctor${p ? `?project=${encodeURIComponent(p)}` : ""}`).catch((e) => {
      list.replaceChildren();
      throw e;
    });
    const fixButton = (c) => {
      if (c.ok || REMOTE) return null;
      if (c.area === "model" || c.area === "config") {
        return el("span", { class: "row check-fix" },
          button("Open Models", () => go("settings", "models"), { primary: true }),
          button("Open Assistants", () => go("settings", "assistants")),
        );
      }
      if (c.area === "repository") return el("span", { class: "row check-fix" }, button("Open Projects", () => go("settings", "projects"), { primary: true }));
      if (c.area === "git") return el("span", { class: "row check-fix" }, link("https://git-scm.com/downloads", "Get Git"));
      if (c.area === "node" || (c.area === "gate" && /\b(?:node|npm)\b/i.test(c.detail ?? ""))) return el("span", { class: "row check-fix" }, link("https://nodejs.org/en/download", "Get Node.js"));
      return null;
    };
    list.replaceChildren(el("p", { class: ready ? "good" : "problem", text: ready ? "Everything is ready." : "Something needs fixing:" }),
      ...checks.map((c) => el("p", { class: c.ok ? "good" : "problem" }, icon(c.ok ? "check" : "x"), el("span", {}, el("strong", { text: `${c.area} ` }), c.detail, !c.ok && c.fix && el("span", { class: "note", text: ` ${c.fix}` }), fixButton(c)))));
  }, { primary: true });
  const head = (title, text, ...actions) => el("div", { class: "setting" }, el("span", {}, el("strong", { text: title }), text && el("small", { text })), ...actions);
  const keys = [[`${MOD}+K`, "Search chats and actions"], [`${MOD}+B`, "Show or hide the sidebar"], [`${alt}+N`, "New chat"], [`${alt}+M`, "Chat or Build"], [`${alt}+S`, "Settings"], ["/", "Go to the text box"], ["/compact", "Shorten a long chat"], ["/clear", "Empty the chat"]];
  const steps = [["Pick a project", "Add one, or create a new one."], ["Say what you want", "It is split into small pieces."], ["The model builds", "In a separate copy. Only pieces that pass your project's checks are kept."], ["You decide", "Look at the changes, then add them to your project."]];
  return [
    !REMOTE && el("section", { class: "item help-check" }, head("Is everything ready?", "Looks for anything that would stop a build. Changes nothing.", check), list),
    el("section", { class: "item" }, head("How it works", null, link("https://vb-harness.vandbruno.net/", "Read the guide")),
      el("ol", { class: "steps" }, steps.map(([title, text]) => el("li", {}, el("strong", { text: title }), el("small", { text }))))),
    !REMOTE && el("details", { class: "item" }, el("summary", {}, icon("right"), "Keyboard shortcuts"), el("table", {}, el("tbody", {}, keys.map(([key, what]) => el("tr", {}, el("td", {}, el("kbd", { text: key })), el("td", { text: what })))))),
    el("section", { class: "item" }, head(app.state.version ? `VB Harness v${app.state.version}` : "VB Harness", "Copy the version when you report a problem.",
      utilRow), updateBox),
  ];
}

async function configTab(again) {
  const { text } = await get("/api/config");
  const area = el("textarea", { class: "config", spellcheck: "false", wrap: "off", "aria-label": "config.json" });
  area.value = text;
  return [el("p", { text: "Every setting, as the file config.json. It is checked before it is saved." }), el("p", { class: "note", text: app.state.configPath }), area, el("div", { class: "row" }, button("Save", async () => {
    await post("/api/config", { text: area.value });
    await loadState();
    go("model");
    await again();
  }, { primary: true }))];
}
