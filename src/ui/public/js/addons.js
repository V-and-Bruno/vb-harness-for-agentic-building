// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

import { REMOTE, app, get, go, pieces, post } from "./api.js";
import { nameOf } from "./composer.js";
import { $, announce, button, confirmed, copy, dialog, dropdown, el, icon, menu, problem, working } from "./dom.js";
import { ICONS } from "./icons.js";

// Add-ons: the list, the question before one may do something, and the frame an open one lives in. An add-on's page is on an
// address of its own, so it cannot touch this one. It sends messages (addon-kit/vbh/v1.js); each is checked by the harness.

const PLACES = { online: "online", network: "on another computer" };
const view = () => $("view");
const signOf = (a) => (Object.hasOwn(ICONS, a.icon) ? a.icon : "plug");
let all = [];
let hear = null; // takes the messages of the open add-on

/** Called when another view takes the place of this one. */
export function closeAddons() {
  hear?.stop();
  hear = null;
}

async function load() {
  ({ addons: all } = await get("/api/addons"));
}

/** The add-ons that are on, below "Add-ons" at the side. */
export function drawAddonList(open = "") {
  if (REMOTE) return;
  const draw = () => $("addon-list").replaceChildren(...all.filter((a) => a.on && a.state === "ready").map((a) =>
    el("button", { type: "button", class: "row-btn", title: a.about || a.name, "aria-current": a.id === open ? "true" : null, onclick: () => go("addons", a.id) }, icon(signOf(a)), el("span", { class: "path", text: a.name }))));
  draw();
  void load().then(draw, () => {});
}

export async function openAddons(id = "") {
  view().replaceChildren(el("div", { class: "col" }, working("Loading")));
  try {
    await load();
    const a = all.find((x) => x.id === id);
    if (a === undefined) return drawAll();
    if (a.state === "ask") {
      drawAll();
      return void askFor(a);
    }
    await drawOne(a);
  } catch (e) {
    view().replaceChildren(el("div", { class: "col" }, problem(e.message), button("All add-ons", () => go("addons"), { icon: "back" })));
  }
}

// --- the list ---

function drawAll() {
  const card = (a) => {
    const state = a.state === "broken" ? el("small", { class: "bad", text: a.problem }) : el("small", { class: "faint", text: [a.state === "ask" ? "Needs your OK" : !a.on ? "Off" : null, a.author && `by ${a.author}`, a.version].filter(Boolean).join(" · ") });
    return el("article", { class: "addon", "data-off": a.on === false ? "" : null },
      el("button", { type: "button", class: "addon-open", disabled: a.state === "broken", onclick: () => (a.on ? go("addons", a.id) : switchTo(a, true)) }, icon(a.state === "broken" ? "alert" : signOf(a)), el("strong", { text: a.name }), a.about && el("span", { text: a.about }), state),
      moreOf(a));
  };
  window.onfocus = () => { if (view().querySelector(".addons")) void load().then(drawAll, () => {}); else window.onfocus = null; }; // a folder may have been copied in
  view().replaceChildren(el("div", { class: "shelf-page addons" }, el("h2", { text: "Add-ons" }), el("p", { class: "note", text: "Give VB Harness a new page: made by you, or by others. Updates leave them alone." }),
    el("div", { class: "row" }, button("Make your own", make, { icon: "plus", primary: true }), button("Add from GitHub", fromGitHub, { icon: "download" }), button("Open the add-ons folder", () => post("/api/addons/folder"), { icon: "folder", title: "Copy the folder of an add-on in here, then come back" }),
      !all.some((a) => a.id === "shop-report") && button("Try the example", async () => {
        const made = await post("/api/addons/make", { example: true });
        await go("addons", made.id);
      }, { quiet: true })),
    all.length > 0 && el("div", { class: "addon-grid" }, all.map(card))));
}

async function switchTo(a, on) {
  await post(`/api/addons/${a.id}/switch`, { on });
  await go("addons", on ? a.id : "");
}

function moreOf(a) {
  const isWhole = a.state !== "broken";
  const more = button("", () => menu(more, [
    isWhole && { label: "Settings", icon: "gear", action: () => askFor(a) },
    isWhole && a.source && { label: "Look for an update", icon: "download", action: () => update(a) },
    isWhole && !a.source && { label: a.published ? "Publish a new version" : "Publish on GitHub", icon: "external", action: () => publish(a) },
    { label: "Copy the prompt for an AI", icon: "copy", detail: "It explains how to change this add-on", action: async () => {
      await copy(await get(`/api/addons/${a.id}/prompt`), more);
      announce("The prompt was copied.");
    } },
    { label: "Open its folder", icon: "folder", action: () => post(`/api/addons/${a.id}/folder`) }, { line: true },
    isWhole && { label: a.on ? "Switch off" : "Switch on", icon: a.on ? "pause" : "play", action: () => switchTo(a, !a.on) },
    { label: "Remove", icon: "trash", danger: true, action: async () => {
      if (!await confirmed(`Remove ${a.name}?`, "Its files and what it stored go to a hidden folder next to your add-ons, until you remove one of the same name again.", "Remove", true)) return;
      await post(`/api/addons/${a.id}/remove`);
      await go("addons");
    } }], { right: true }), { icon: "more", quiet: true, "aria-label": `More for ${a.name}` });
  return more;
}

// --- coming in ---

function make() {
  const name = el("input", { class: "input", placeholder: "Such as Weekly report", "aria-label": "Name", maxlength: "40", onkeydown: (ev) => { if (ev.key === "Enter") done.click(); } });
  const fault = el("div");
  const done = button("Make it", async () => {
    try {
      const a = await post("/api/addons/make", { name: name.value });
      await post(`/api/addons/${a.id}/agree`, {});
      box.close();
      await go("addons", a.id);
      made(a);
    } catch (e) {
      fault.replaceChildren(problem(e.message));
    }
  }, { primary: true });
  const box = dialog("Make your own", el("div", { class: "stack" }, el("p", { text: "What is it called?" }), name, fault), [done]);
  name.focus();
}

function made(a) {
  const words = button("Copy the prompt", async () => copy(await get(`/api/addons/${a.id}/prompt`), words), { icon: "copy", primary: true });
  dialog(`${a.name} is ready`, el("div", { class: "stack" }, el("p", { text: "It is a page with a note for now. Let an AI turn it into what you want:" }),
    el("ol", { class: "plain-steps" }, el("li", { text: "Copy the prompt. It holds everything an AI must know." }), el("li", { text: "Paste it into any AI that can write files, and say what the add-on should do." }), el("li", { text: "Press Reload here to see it." }))),
  [button("Open its folder", () => post(`/api/addons/${a.id}/folder`), { icon: "folder" }), words]);
}

function fromGitHub() {
  const from = el("input", { class: "input", placeholder: "owner/name", "aria-label": "Address on GitHub", spellcheck: "false", onkeydown: (ev) => { if (ev.key === "Enter") look.click(); } });
  const fault = el("div");
  const look = button("Look at it", async () => {
    try {
      const found = await post("/api/addons/look", { from: from.value });
      box.close();
      await askFor(found.addon, found);
    } catch (e) {
      fault.replaceChildren(problem(e.message));
    }
  }, { primary: true });
  const box = dialog("Add from GitHub", el("div", { class: "stack" }, el("p", { text: "Paste its address." }), from, fault,
    el("p", { class: "note" }, el("a", { href: "https://github.com/topics/vb-harness-addon", target: "_blank", rel: "noopener noreferrer", text: "See what others made" }))), [look]);
  from.focus();
}

async function update(a) {
  const found = await post(`/api/addons/${a.id}/update`);
  if (found.newest) return dialog("Nothing new", el("p", { text: `${a.name} ${a.version} is the newest.` }));
  await askFor(found.addon, found, a.model);
}

const modelsFor = (had) => app.state.models.filter((m) => m.reminds && (!m.error || (m.profile === had?.profile && m.model === had?.model)));
const choiceOf = (m) => [m, m.place === "here" ? nameOf(m) : `${nameOf(m)} · ${PLACES[m.place]}`];

/** Which model it asks, at the moment it is needed. @returns the add-on with its model, or null */
function chooseModel(a) {
  return new Promise((done) => {
    const models = modelsFor(a.model);
    if (models.length === 0) {
      dialog(`${a.name} wants to ask a model`, el("p", { text: "No model is running. Start one, or connect one in Settings." }), [button("Open Settings", () => go("settings", "models"), { primary: true })]);
      return done(null);
    }
    let model = models.find((m) => m.place === "here") ?? models[0];
    const note = el("p", { class: "note" });
    const say = () => { note.textContent = model.place === "here" ? "It stays on this computer." : `What the add-on asks is sent to ${nameOf(model)}, ${PLACES[model.place]}.`; };
    const pick = el("div");
    const draw = () => {
      say();
      pick.replaceChildren(dropdown("Model", models.map(choiceOf), model, (m) => {
        model = m;
        draw();
      }));
    };
    draw();
    const box = dialog(`Which model may ${a.name} ask?`, el("div", { class: "stack" }, pick, note), [button("Use it", async () => {
      done(await post(`/api/addons/${a.id}/agree`, { model: { profile: model.profile, model: model.model } }).catch(() => null));
      box.close();
    }, { primary: true })], () => done(null));
  });
}

/**
 * What an add-on wants, and the settings it needs: one card, one yes.
 * @param a the add-on @param found when it was only fetched yet: its stage, and the version that is here now
 */
async function askFor(a, found = null, had = a.model) {
  const { asks } = a;
  const models = modelsFor(had);
  let model = models.find((m) => m.profile === had?.profile && m.model === had?.model) ?? models.find((m) => m.place === "here") ?? null;
  const values = new Map(asks.settings.map((s) => [s.name, s.value]));
  const fault = el("div");
  const list = el("ul", { class: "addon-wants" });
  const drawList = () => list.replaceChildren(...[
    asks.model && el("li", {}, icon("chip"), el("div", {}, el("strong", { text: "Ask a model" }), dropdown("Model", [[null, "Choose later"], ...models.map(choiceOf)], model, (m) => {
        model = m;
        drawList();
      }), model && model.place !== "here" && el("p", { class: "note", text: `What the add-on asks is sent to ${nameOf(model)}, ${PLACES[model.place]}.` }))),
    asks.tools.length > 0 && el("li", {}, icon("chat"), el("div", {}, el("strong", { text: "Answer your chats" }), el("ul", { class: "plain-steps" }, asks.tools.map((t) => el("li", {}, t.about,
      t.readsByPost.length > 0 && el("p", { class: "note", text: `It says that this only reads: ${t.readsByPost.join(", ")}` })))), el("p", { class: "note", text: "In Chat and Agent a model can look these things up, and change nothing. You are asked before an online model sees any of it." }))),
    ...asks.addresses.map((x) => el("li", {}, icon("globe"), el("div", {}, el("strong", { text: `Reach ${x.address}` })))),
  ].filter(Boolean));
  drawList();
  const box_ = (s) => {
    const input = el("input", { class: "input", value: s.value, placeholder: s.example || (s.kind === "key" ? "MY_DASHBOARD_KEY" : s.kind === "address" ? "https://" : ""), spellcheck: "false", autocomplete: "off", "aria-label": s.label, oninput: () => values.set(s.name, input.value) });
    const help = [s.help && el("small", { class: "note", text: s.help }), s.kind === "key" && el("small", { class: "note", text: `The name of the environment variable that holds it, never the key itself. The add-on does not see it.${s.value && !s.isSet ? " That variable is not set: set it, then start VB Harness again." : ""}` }),
      s.kind === "address" && el("small", { class: "note", text: "The add-on may reach this address." })];
    return el("label", { class: "stack tight" }, el("span", { text: s.label }), input, help);
  };
  const asksNothing = !asks.model && asks.addresses.length === 0 && asks.settings.length === 0 && asks.tools.length === 0;
  const yes = button(found?.was ? `Update to ${a.version}` : found ? "Add it" : a.state === "ready" ? "Save" : "Allow", async () => {
    try {
      if (found) await post("/api/addons/add", { stage: found.stage });
      found = null; // it is in now: a second try only saves the settings
      await post(`/api/addons/${a.id}/agree`, { model: model && { profile: model.profile, model: model.model }, settings: Object.fromEntries(values) });
      box.close();
      await go("addons", a.id);
    } catch (e) {
      fault.replaceChildren(problem(e.message));
    }
  }, { primary: true });
  const box = dialog(found?.was ? `Update ${a.name}?` : found ? `Add ${a.name}?` : a.name, el("div", { class: "stack" }, el("p", { text: a.about || "It does not say what it does." }),
    found && el("p", { class: "note", text: `${a.author ? `By ${a.author}, from` : "From"} github.com/${found.source.repo}. Nobody checked it: add what you trust.` }),
    found?.asksMore && el("p", { class: "needs", text: "This version asks for more than the one you have." }),
    list.childElementCount > 0 && [el("h3", { text: "It wants to" }), list], asksNothing && el("p", { class: "note", text: "It asks for nothing. It can only remember what you write in it." }), asks.settings.map(box_), fault),
  [yes]);
}

// --- an open add-on ---

const themeNow = () => {
  const { mode } = document.documentElement.dataset;
  return mode === "light" || mode === "dark" ? mode : matchMedia("(prefers-color-scheme: light)").matches ? "light" : "dark";
};

async function drawOne(a) {
  closeAddons();
  const { url } = await post(`/api/addons/${a.id}/open`);
  const fault = el("div", { class: "addon-fault", role: "alert", hidden: true });
  const asking = el("span", { class: "addon-asking", hidden: true });
  const frame = el("iframe", { class: "addon-frame", "aria-label": a.name, sandbox: "allow-scripts allow-same-origin allow-forms allow-modals", referrerpolicy: "no-referrer", src: url });
  const modelButton = el("span");
  const drawModel = () => {
    const m = a.modelInfo;
    modelButton.replaceChildren(button(m ? `${m.name}${m.place === "here" ? "" : ` · ${PLACES[m.place]}`}` : "No model yet", () => askFor(a), { icon: "chip", quiet: true, title: "The model this add-on asks" }));
  };
  drawModel();
  view().replaceChildren(el("div", { class: "addon-page" }, el("header", { class: "docs-bar" }, button("All add-ons", () => go("addons"), { icon: "back", quiet: true }), el("strong", { text: a.name }), el("span", { class: "grow" }), asking,
    a.asks.model && modelButton,
    button("Reload", () => go("addons", a.id), { quiet: true }), moreOf(a)), fault, frame));
  const faults = new Set();
  hear = listen(a, frame, new URL(url).origin, asking, (one) => {
    if (faults.size < 8) faults.add(one);
    const text = [...faults].join("\n");
    fault.hidden = false;
    const copy_ = button("Copy", () => copy(`The add-on "${a.name}" has a fault in VB Harness: ${text}`, copy_), { icon: "copy", quiet: true });
    fault.replaceChildren(icon("alert"), el("span", { class: "path", title: text, text }), copy_, button("", () => { fault.hidden = true; }, { icon: "x", quiet: true, "aria-label": "Close" }));
  }, drawModel);
}

/** Answers the messages of one frame, and of nothing else. */
function listen(a, frame, origin, asking, onFault, onModel) {
  const running = new Map();
  const say = (data) => frame.contentWindow?.postMessage({ vbh: 1, ...data }, origin);
  const drawAsking = () => {
    asking.hidden = running.size === 0;
    asking.replaceChildren(el("span", { class: "spin" }), `Asking ${a.modelInfo?.name ?? "the model"}`, button("Stop", () => { for (const c of running.values()) c.abort(); }, { quiet: true }));
  };

  let choosing = null; // one question for all that wait
  async function ask(id, params) {
    if (a.asks.model && a.modelInfo === null) {
      choosing ??= chooseModel(a).finally(() => { choosing = null; });
      const now = await choosing;
      if (now === null) throw new Error("no model was chosen");
      Object.assign(a, now);
      onModel();
    }
    const stop = new AbortController();
    running.set(id, stop);
    drawAsking();
    let answer = null;
    try {
      await pieces(`/api/addons/${a.id}/ask`, params, { signal: stop.signal, on: (event, d) => {
        if (event === "piece") say({ id, piece: d.text });
        else if (event === "done") answer = d.text;
        else throw new Error(d.error);
      } });
      if (answer === null) throw new Error("the connection to the model was lost");
      return answer;
    } catch (e) {
      throw stop.signal.aborted ? new Error("stopped") : e;
    } finally {
      running.delete(id);
      drawAsking();
    }
  }

  async function save({ name, text }) {
    const plain = String(name ?? "").replace(/[\\/:*?"<>|\p{Cc}]+/gu, " ").replace(/^[. ]+|[. ]+$/g, "").slice(0, 120) || "file.txt";
    if (typeof text !== "string") throw new Error("save needs a name and a text");
    if (!await confirmed(`Save ${plain}?`, `${a.name} wants to give you this file.`, "Save")) throw new Error("the user did not save it");
    const href = URL.createObjectURL(new Blob([text], { type: "application/octet-stream" }));
    el("a", { href, download: plain }).click();
    setTimeout(() => URL.revokeObjectURL(href), 10_000);
    return null;
  }

  async function open({ url }) {
    if (!/^https?:\/\//i.test(String(url))) throw new Error("open needs an https address");
    if (!await confirmed("Open this page?", String(url).slice(0, 300), "Open")) throw new Error("the user did not open it");
    window.open(String(url), "_blank", "noopener,noreferrer");
    return null;
  }

  const answer = async (id, method, params) => {
    if (method === "ask") return ask(id, params);
    if (method === "save") return save(params);
    if (method === "open") return open(params);
    const { result } = await post(`/api/addons/${a.id}/call`, { method, params });
    return method === "info" ? { ...result, theme: themeNow() } : result;
  };
  const take = (/** @type {MessageEvent} */ ev) => {
    if (ev.source !== frame.contentWindow || ev.origin !== origin || ev.data?.vbh !== 1) return;
    const { id, method, params, fault } = ev.data;
    if (typeof fault === "string") return onFault(fault.slice(0, 2000));
    if (method === "stop") return running.get(id)?.abort();
    if (typeof method !== "string") return;
    void answer(id, method, params ?? {}).then((result) => say({ id, result }), (e) => say({ id, error: e.message }));
  };
  const look = new MutationObserver(() => say({ theme: themeNow() }));
  look.observe(document.documentElement, { attributes: true, attributeFilter: ["data-mode"] });
  window.addEventListener("message", take);
  return { stop: () => {
    window.removeEventListener("message", take);
    look.disconnect();
    for (const c of running.values()) c.abort();
  } };
}

// --- going out ---

/** Publishing happens on GitHub's own pages, by the user: VB Harness never writes there. */
async function publish(a) {
  const { files, fix, ready, name, about } = await get(`/api/addons/${a.id}/check`);
  if (!ready) {
    const text = `Put this right before the add-on is published:\n${fix.map((f) => `- ${f}`).join("\n")}`;
    const copy_ = button("Copy for an AI", () => copy(text, copy_), { icon: "copy", primary: true });
    return void dialog("Almost ready", el("div", { class: "stack" }, el("p", { text: "Put this right first:" }), el("ul", {}, fix.map((f) => el("li", { text: f })))), [button("Open its folder", () => post(`/api/addons/${a.id}/folder`), { icon: "folder" }), copy_]);
  }
  const body = el("div", { class: "stack" });
  const box = dialog("Publish on GitHub", body);
  const link = (href, text) => el("a", { class: "btn", href, target: "_blank", rel: "noopener noreferrer", text });
  const step = (n, title, ...parts) => body.replaceChildren(el("p", { class: "note", text: `Step ${n} of 3` }), el("h3", { text: title }), ...parts);
  const second = (repo) => step(2, "Put the files in", el("p", { text: `Open both. Drag everything in the folder (${files.length} ${files.length === 1 ? "file" : "files"}) onto GitHub's page, then press Commit changes there.` }),
    el("div", { class: "row" }, button("Open the folder", () => post(`/api/addons/${a.id}/folder`), { icon: "folder" }), link(`https://github.com/${repo}/upload/main`, "Open GitHub's page")),
    el("div", { class: "row actions" }, button("I did that", () => third(repo), { primary: true })));
  const third = async (repo) => {
    step(3, "Looking at it", working("Asking GitHub"));
    try {
      const { addon } = await post("/api/addons/look", { from: repo, isMine: a.id });
      await post(`/api/addons/${a.id}/published`, { address: repo });
      const copy_ = button("Copy the address", () => copy(repo, copy_), { icon: "copy", primary: true });
      step(3, "It is out", el("p", { text: `Version ${addon.version} is on GitHub. Anyone can add it with this address:` }), el("p", {}, el("strong", { text: repo })),
        el("p", { class: "note", text: "So that others find it, add the topic vb-harness-addon there: the small wheel next to About." }), el("div", { class: "row actions" }, link(`https://github.com/${repo}`, "Open it"), copy_));
    } catch (e) {
      step(3, "It is not there yet", problem(e.message), el("div", { class: "row actions" }, button("Back", () => second(repo)), button("Look again", () => third(repo), { primary: true })));
    }
  };
  if (a.published) return second(a.published);
  const where = el("input", { class: "input", placeholder: `https://github.com/you/${name}`, "aria-label": "Address of the repository", spellcheck: "false" });
  const fault = el("div");
  step(1, "Make a place for it", el("p", { text: "On GitHub's page, press Create repository. Then paste its address here." }),
    el("div", { class: "row" }, link(`https://github.com/new?${new URLSearchParams({ name, description: about, visibility: "public" })}`, "Open GitHub's page")), where, fault,
    el("div", { class: "row actions" }, button("Next", () => {
      const [, repo] = /^(?:https?:\/\/)?(?:www\.)?(?:github\.com\/)?([A-Za-z0-9][\w-]*\/[\w.-]+?)(?:\.git)?\/?$/.exec(where.value.trim()) ?? [];
      if (!repo) return fault.replaceChildren(problem("Paste the address from the top of your browser."));
      second(repo);
    }, { primary: true })));
  void box;
}
