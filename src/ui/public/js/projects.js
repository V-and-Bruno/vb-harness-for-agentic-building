// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

import { REMOTE, app, ask, get, go, loadState, post } from "./api.js";
import { button, choices, dialog, el, icon, problem, remember, working } from "./dom.js";
import { publishSite } from "./publish.js";

// Projects: link, clone or create one; the one-click fixes; and previews. Anything that downloads or runs a command first
// shows exactly what, and runs after the user's click.

const TEMPLATES = [["scoot", "Website", "Say what it is for. VB Scoot asks the rest and writes the code."], ["scoot-web", "Website with sign-in", "The same, and it keeps what people send you."], ["blank", "Plain HTML", "Ready at once, nothing to download."], ["astro", "Astro", "Fast websites and blogs."], ["nextjs", "Next.js", "React apps with pages."], ["vite", "Vite + React", "A small React app."]];

async function chosen(project) {
  await loadState();
  remember("project", project.name);
  go("project", project.name);
}

/** What a command will do; shown before it runs. */
const plan = ({ command, target, note }) => el("div", { class: "plan" }, el("p", { text: note ?? `This will happen in ${target}:` }), el("pre", { text: command }));

/** A new website: VB Scoot (with or without sign-in) or Astro. name: what to suggest. */
export function makeWebsite(name = "") {
  const body = el("div", { class: "stack" });
  const box = dialog("Make a website", body, [], () => {});
  const form = create(box, TEMPLATES.filter(([id]) => id === "scoot" || id === "scoot-web" || id === "astro"), name);
  body.replaceChildren(...form.fields);
  box.actions.replaceChildren(form.submit);
  form.fields[0].focus();
}

export function addProject(kind = "link") {
  const body = el("div", { class: "stack" });
  const box = dialog("Add a project", body, [], () => {});
  const draw = (now) => {
    const form = { link, clone, create }[now](box);
    body.replaceChildren(choices("How", [["link", "Folder on this computer", "A project you already have.", "folder"], ["create", "New project", "Start from a template.", "sparkles"], ["clone", "From the internet", "Copy a Git repository.", "globe"]], now, draw), ...form.fields);
    box.actions.replaceChildren(form.submit);
    form.fields.find((f) => f.matches("input"))?.focus();
  };
  draw(kind);
}

const enterClicks = (input, submit) => input.addEventListener("keydown", (ev) => { if (ev.key === "Enter" && !ev.isComposing) submit.click(); });

function link(box) {
  const path = el("input", { class: "input grow", placeholder: "Paste the folder's path", spellcheck: "false", "aria-label": "Folder" });
  const says = el("div", { "aria-live": "polite" });
  let [found, turn, timer] = [null, 0, null];
  const look = async () => {
    const mine = turn += 1;
    found = null;
    if (path.value.trim() === "") return says.replaceChildren();
    let shown;
    try {
      const s = await post("/api/projects/validate", { path: path.value.trim() });
      if (mine !== turn) return;
      found = s;
      const checks = s.fixes?.some((f) => f.id === "checks");
      const noGit = !s.git && /not a git repository/i.test(s.error ?? "");
      shown = noGit ? el("p", { text: "This folder has no version history (Git) yet. Adding it also sets that up, so every change can be undone." }) :
        checks ? el("p", { class: "good", text: "Found the project and its checks." }) : s.error ? problem(s.error) : el("p", { class: "good", text: `Found ${[s.stack, s.branch && `branch ${s.branch}`].filter(Boolean).join(", ") || "it"}.` });
    } catch (e) {
      shown = problem(e.message);
    }
    if (mine === turn) says.replaceChildren(shown);
  };
  path.addEventListener("input", () => {
    clearTimeout(timer);
    timer = setTimeout(look, 300);
  });
  const browse = button("Browse…", async () => {
    const { path: picked } = await post("/api/projects/pick");
    if (!picked) return;
    path.value = picked;
    await look();
  }, { icon: "folder" });
  let agreed = false;
  const submit = button("Add project", async () => {
    const at = path.value.trim();
    if (at === "") throw new Error("Choose a folder first.");
    if (found === null) await look();
    if (found && !found.git && !agreed) {
      const { confirm } = await ask("/api/projects/init-git", { path: at });
      if (confirm) {
        says.replaceChildren(plan(confirm));
        agreed = true;
        return;
      }
    }
    if (agreed) await post("/api/projects/init-git", { path: at, confirm: true });
    await chosen(await post("/api/projects/link", { path: at, addChecks: agreed || found?.fixes?.some((f) => f.id === "checks") === true }));
    box.close();
  }, { primary: true });
  path.addEventListener("input", () => { agreed = false; });
  enterClicks(path, submit);
  return { fields: [el("div", { class: "row" }, path, !app.state.android && browse), says], submit };
}

const create = (box, templates = TEMPLATES, suggested = "") => {
  const all = templates === TEMPLATES;
  if (all) templates = TEMPLATES.map(([id, title, text]) => [id, title, text, null, id === "scoot" && "Recommended"]);
  const name = el("input", { class: "input", value: suggested, placeholder: "Name, for example my-site", spellcheck: "false", "aria-label": "Name" });
  let template = all && app.state.missing?.includes("npm") ? "blank" : templates[0][0]; // the blank one needs no npm
  const pick = el("div");
  const draw = (refocus = false) => {
    const group = choices("Template", templates, template, (t) => {
      template = t;
      form.reset();
      draw(true);
    });
    pick.replaceChildren(group);
    if (refocus) group.querySelector('[role="radio"][aria-checked="true"]')?.focus();
  };
  const form = confirmForm(box, "create", "Create project", () => ({ name: name.value.trim(), template }), [name]);
  draw();
  return { fields: [name, pick, form.says], submit: form.submit };
};

const clone = (box) => {
  const url = el("input", { class: "input", placeholder: "https://github.com/owner/project.git", spellcheck: "false", "aria-label": "Address" });
  const name = el("input", { class: "input", placeholder: "Name (optional)", spellcheck: "false", "aria-label": "Name" });
  const { says, submit } = confirmForm(box, "clone", "Copy project", () => ({ url: url.value.trim(), name: name.value.trim() }), [url, name]);
  return { fields: [url, name, says], submit };
};

// The first click shows the command, the second runs it.
function confirmForm(box, action, label, data, inputs) {
  const says = el("div", { "aria-live": "polite" });
  let shown = false;
  const reset = () => {
    shown = false;
    says.replaceChildren();
    submit.textContent = "Continue";
  };
  const submit = button("Continue", async () => {
    if (!shown) {
      const { confirm, done } = await ask(`/api/projects/${action}`, data());
      if (confirm) {
        says.replaceChildren(plan(confirm));
        submit.textContent = label;
        shown = true;
        return;
      }
      await chosen(done);
      return box.close();
    }
    says.replaceChildren(working("Working… this can take a few minutes."));
    try {
      await chosen(await post(`/api/projects/${action}`, { ...data(), confirm: true }));
    } catch (e) {
      reset();
      throw e;
    }
    box.close();
  }, { primary: true });
  for (const input of inputs) {
    input.addEventListener("input", reset);
    enterClicks(input, submit);
  }
  return { says, submit, reset };
}

/** Run a one-click fix: first its exact command, then its result. */
export async function applyFix(path, body, after) {
  const { confirm, done } = await ask(path, body);
  if (!confirm) return after(done);
  const says = el("div", {}, plan(confirm));
  const run = button(confirm.note ? "Add these checks" : "Run it", async () => {
    says.replaceChildren(working("Running… this can take a few minutes."));
    let result;
    try {
      result = await post(path, { ...body, confirm: true });
    } catch (e) {
      says.replaceChildren(plan(confirm));
      throw e;
    }
    await loadState();
    go("project");
    if (result.ok) {
      box.close();
      return after(result);
    }
    says.replaceChildren(problem("It did not finish. This is what it said last:"), el("pre", { text: result.output }));
    box.actions.replaceChildren(button("Close", () => box.close(), { primary: true }));
  }, { primary: true });
  const box = dialog(confirm.action, says, [button("Cancel", () => box.close()), run]);
}

/** Open the project's own dev server. what: {project} or {run} */
export async function preview(what) {
  const says = el("div", { class: "stack" }, working("Starting…"));
  let [open, key] = [true, null];
  const stop = button("Stop the preview", async () => {
    await post("/api/previews/stop", { key });
    box.close();
  });
  const box = dialog("Preview", says, [stop], () => { open = false; });
  try {
    let view = await post("/api/previews/start", what);
    key = view.key;
    while (open && view.alive && !view.ready) {
      await new Promise((r) => setTimeout(r, 800));
      view = (await get("/api/previews")).find((p) => p.key === key) ?? { ...view, alive: false };
    }
    if (!open) return;
    says.replaceChildren(...(view.ready ? [el("p", { text: "It is running on this computer." }), el("a", { class: "btn primary", href: view.url, target: "_blank", rel: "noopener noreferrer", text: "Open in a new tab" }),
      el("p", { class: "note", text: "It keeps running until you stop it here, in Settings, or close VB Harness." })] : [problem("The preview stopped:"), el("pre", { text: view.output || "It said nothing." })]));
  } catch (e) {
    says.replaceChildren(problem(e.message));
  }
}

/** The Projects page of Settings. */
export async function projectsTab(redrawTab) {
  if (!app.state.configured) return [el("p", { text: "Connect a model first, then add your projects here." })];
  await loadState();
  const running = await get("/api/previews");
  const refresh = async () => {
    await loadState();
    go("project");
    redrawTab();
  };
  return [
    el("div", { class: "row" }, button("Add a project", () => addProject(), { icon: "plus", primary: true })),
    app.projects.length === 0 && el("p", { text: "No projects yet." }),
    ...app.projects.map((p) => el("section", { class: "item" }, el("div", { class: "row" }, icon("folder"), el("strong", { text: p.name }), el("span", { class: "faint path", text: p.display, title: p.display }), el("span", { class: "grow" }),
      p.preview && button("Preview", () => preview({ project: p.name }), { quiet: true }),
      p.publish && !REMOTE && button(p.online ? "Update the live site" : "Put it online", () => publishSite({ project: p.name, online: p.online, onDone: refresh }), { icon: "globe", quiet: true }),
      p.linked && button("Remove", async () => {
        await post("/api/projects/unlink", { name: p.name });
        await refresh();
      }, { quiet: true, title: "Takes it off this list. The folder stays." })),
    p.error ? problem(p.error) : el("p", { class: "note" }, [p.stack, p.branch && `branch ${p.branch}`, "ready to build"].filter(Boolean).join(" · "),
      p.online && [" · live at ", el("a", { href: p.online.address, target: "_blank", rel: "noopener noreferrer", text: p.online.address.replace(/^https?:\/\//, "") })]),
    p.fixes.length > 0 && el("div", { class: "row" }, p.fixes.map((f) => button(f.label, () => applyFix("/api/projects/fix", { name: p.name, fix: f.id }, refresh), { title: f.command }))))),
    running.length > 0 && el("h3", { text: "Running previews" }),
    ...running.map((v) => el("div", { class: "row" }, el("a", { href: v.url, target: "_blank", rel: "noopener noreferrer", text: v.label }), el("span", { class: "grow" }), button("Stop", async () => {
      await post("/api/previews/stop", { key: v.key });
      redrawTab();
    }))),
  ];
}
