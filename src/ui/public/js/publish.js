// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

import { REMOTE, get, post } from "./api.js";
import { button, copyButton, dialog, el, icon, problem, working } from "./dom.js";

// "Put it online" for a VB Scoot site inside VB Harness.
// One screen, one main action at a time, plain words, pure DOM (I15). Only runs on this computer (never LAN).

const SIGN_UP = "https://dash.cloudflare.com/sign-up";
const DASH_SITES = "https://dash.cloudflare.com/?to=/:account/workers-and-pages";

const externalLink = (label, href, { primary = false, quiet = false } = {}) =>
  el("a", { class: `btn${primary ? " primary" : ""}${quiet ? " quiet" : ""}`, href, target: "_blank", rel: "noopener noreferrer" }, label, icon("external"));

const safeUrl = (value) => (typeof value === "string" && /^https?:\/\//i.test(value) ? value : null);

/**
 * Open the "Put it online" dialog for a VB Scoot project.
 * @param {{ project: string, runId?: string, branch?: string | null, kept?: boolean, online?: { address: string, at: string } | null, onDone?: () => void }} opts
 */
export function publishSite({ project, runId = "", branch = null, kept = true, online = null, onDone = null }) {
  if (REMOTE) return;
  const content = el("div", { class: "stack pub" }, working("Checking your site…"));
  let open = true;
  let timer = null;
  let lastKey = "";
  let notifiedOnline = false;

  const stopTimer = () => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  };

  const title = !kept && branch ? "Keep and put online" : online ? "Update the live site" : "Put it online";
  const box = dialog(title, content, [button("Close", () => box.close(), { quiet: true })], () => {
    open = false;
    stopTimer();
  });

  const query = () => `/api/publish?project=${encodeURIComponent(project)}${runId ? `&run=${encodeURIComponent(runId)}` : ""}`;

  const schedule = () => {
    stopTimer();
    if (!open) return;
    timer = setTimeout(() => {
      timer = null;
      void poll();
    }, 500);
  };

  const showError = (msg, retry) => {
    content.replaceChildren(
      problem(msg),
      el("div", { class: "row" }, button("Try again", retry, { primary: true })),
    );
  };

  const render = (data) => {
    if (!open) return;
    const key = JSON.stringify({ s: data.state, b: data.busy });
    if (key !== lastKey) {
      lastKey = key;
      drawState(data.state);
    }
    if (data.state?.step === "online" && !notifiedOnline) {
      notifiedOnline = true;
      onDone?.();
    }
    if (data.busy) schedule();
  };

  const poll = async () => {
    if (!open) return;
    try {
      render(await get(query()));
    } catch (e) {
      if (open) showError(e.message, () => { lastKey = ""; void poll(); });
    }
  };

  const send = async (payload) => {
    if (!open) return;
    stopTimer();
    try {
      const data = await post("/api/publish/press", { project, ...payload });
      lastKey = "";
      render(data);
    } catch (e) {
      if (open) showError(e.message, () => { lastKey = ""; void poll(); });
    }
  };

  const set = (...nodes) => content.replaceChildren(...nodes.filter(Boolean));

  const startFlow = async () => {
    set(working("Checking your site…"));
    try {
      const data = await get(query());
      if (!open) return;
      const fresh = !data.busy && (data.state === null || data.state.step === "online" || data.state.step === "problem");
      if (fresh) await send({ press: "start" });
      else render(data);
    } catch (e) {
      if (open) showError(e.message, startFlow);
    }
  };

  const drawKeepFirst = (branchName, noteText = null) => {
    const command = `git merge ${branchName}`;
    const manual = el("details", { class: "note", open: Boolean(noteText) },
      el("summary", { text: "Or run it in a terminal" }),
      el("div", { class: "row command" }, el("code", { class: "grow", text: command }), copyButton(command)),
    );
    set(
      el("p", { text: `This build's changes are still on their own branch, so ${project} does not have them yet. Keep them in your project first, then put the site online.` }),
      noteText && problem(noteText),
      el("div", { class: "row" },
        runId ? button("Keep changes and continue", async () => {
          try {
            await post(`/api/runs/${runId}/keep`, { confirm: true });
            if (!open) return;
            await startFlow();
          } catch (e) {
            if (open) drawKeepFirst(branchName, e.message);
          }
        }, { primary: true }) : button("I kept them — continue", async () => {
          const data = await get(query());
          if (!open) return;
          if (data.kept) await startFlow();
          else drawKeepFirst(branchName, "Those changes are not in the project folder yet. Run the command below, then try again.");
        }, { primary: true }),
        button("Publish what is in the folder anyway", () => startFlow(), { quiet: true }),
      ),
      manual,
    );
  };

  const drawState = (state) => {
    if (!state) {
      set(working("One moment…"));
      return;
    }
    switch (state.step) {
      case "looking":
        set(working(state.says || "Checking…"));
        break;

      case "account":
        set(
          el("h3", { text: "1. Sign in to Cloudflare (free)" }),
          el("p", { text: "Cloudflare hosts your site for free. Making an account and pressing Allow happen on Cloudflare's own page. Your password stays there." }),
          el("div", { class: "row" },
            button("Sign in to Cloudflare (free)", () => send({ press: "signIn" }), { primary: true }),
            externalLink("I have no account yet", SIGN_UP, { quiet: true }),
          ),
        );
        break;

      case "waiting": {
        const href = safeUrl(state.link);
        set(
          working("Waiting for Cloudflare…"),
          el("p", { text: "Finish signing in on Cloudflare's page and press Allow." }),
          el("div", { class: "row" },
            href && externalLink("Open Cloudflare page", href, { primary: true }),
            button("Cancel", () => send({ press: "stop" })),
          ),
        );
        break;
      }

      case "choose": {
        const accounts = Array.isArray(state.accounts) ? state.accounts : [];
        set(
          el("h3", { text: "Choose your Cloudflare account" }),
          el("p", { text: "You have more than one account. Pick the one for this site." }),
          el("div", { class: "stack" }, accounts.map((a) =>
            button(a.name, () => send({ press: "account", account: a.id })),
          )),
        );
        break;
      }

      case "repair": {
        const hurdles = Array.isArray(state.hurdles) ? state.hurdles : [];
        const canFix = hurdles.some((h) => h.do === "repair");
        set(
          el("h3", { text: "Fix before going online" }),
          el("p", { class: "note", text: "The live site is built for visitors (without preview tools or test passwords) once these are ready." }),
          ...hurdles.map((h) => el("div", { class: "pub-card" },
            el("strong", { text: h.says }),
            el("p", { text: h.way }),
            h.do === "ask" && h.ask && el("div", { class: "row" }, copyButton(h.ask, "Copy question")),
          )),
          el("div", { class: "row" },
            canFix && button("Repair automatically", () => send({ press: "repair" }), { primary: true }),
            button("Check again", () => send({ press: "go" }), { primary: !canFix }),
          ),
        );
        break;
      }

      case "name": {
        const input = el("input", { class: "input", type: "text", value: state.name ?? "", autocomplete: "off", spellcheck: "false", maxlength: "50", "aria-label": "Site address name" });
        const preview = el("strong", { text: state.name || "…" });
        const submit = () => send({ press: "name", name: input.value, same: false });
        input.addEventListener("input", () => { preview.textContent = input.value.trim().toLowerCase() || "…"; });
        input.addEventListener("keydown", (ev) => { if (ev.key === "Enter" && !ev.isComposing) { ev.preventDefault(); void submit(); } });
        set(
          el("h3", { text: "Choose your site's address" }),
          el("label", {}, "Site name", input),
          el("div", { class: "pub-addr" }, state.before ?? "https://", preview, state.after ?? ".pages.dev"),
          state.wrong && problem(state.wrong),
          el("div", { class: "row" },
            button("Use this address", submit, { primary: true }),
            state.taken && button("This is my site — update it", () => send({ press: "name", name: input.value, same: true })),
          ),
        );
        input.focus();
        break;
      }

      case "yes": {
        const pages = Number(state.pages) || 0;
        const pageWord = `${pages} ${pages === 1 ? "page" : "pages"}${state.web ? ", with database and admin panel" : ""}`;
        set(
          el("h3", { text: state.online ? "Ready to update" : "Ready to put online" }),
          el("p", {}, el("strong", { text: "Everyone on the internet will be able to see this." })),
          el("div", { class: "pub-addr", text: state.likely ?? "" }),
          el("p", { class: "note", text: `${pageWord}. Built for production (without preview tools or test passwords). Nothing is sent before you press below.` }),
          el("div", { class: "row" },
            button(state.online ? "Update the live site" : "Put it online", () => send({ press: "yes" }), { icon: "globe", primary: true }),
            state.nobody && button("Make my admin sign-in", () => send({ press: "nobody" })),
          ),
        );
        break;
      }

      case "working": {
        const steps = Array.isArray(state.steps) ? state.steps : [];
        const now = Number(state.now) || 0;
        set(
          el("h3", { text: "Putting your site online…" }),
          el("ol", { class: "pub-steps" }, steps.map((label, i) =>
            el("li", { class: i < now ? "done" : i === now ? "now" : null },
              i < now ? icon("done") : i === now ? el("span", { class: "spin" }) : icon("circle"),
              el("span", { text: label }),
            ),
          )),
        );
        break;
      }

      case "admin": {
        const emailEl = el("input", { class: "input", type: "email", required: true, autocomplete: "email", placeholder: "me@my-site.com" });
        const passEl = el("input", { class: "input", type: "password", required: true, minlength: "10", autocomplete: "new-password" });
        const submitBtn = el("button", { type: "submit", class: "btn primary", text: "Make my sign-in" });
        const form = el("form", { class: "stack" },
          el("label", {}, "Email", emailEl),
          el("label", {}, "Password (at least 10 characters)", passEl),
          el("div", { class: "row" },
            submitBtn,
            button("Do this later", () => send({ press: "later" }), { quiet: true }),
          ),
        );
        form.addEventListener("submit", (ev) => {
          ev.preventDefault();
          if (submitBtn.disabled) return;
          submitBtn.disabled = true;
          const email = emailEl.value;
          const password = passEl.value;
          passEl.value = "";
          void send({ press: "admin", email, password }).finally(() => { submitBtn.disabled = false; });
        });
        set(
          el("h3", { text: "Create your admin sign-in" }),
          el("p", {}, "Choose your email and password for ", el("strong", { text: `${state.address ?? ""}/admin` }), ". Your password is never saved in a log or on this computer."),
          state.wrong && problem(state.wrong),
          form,
        );
        emailEl.focus();
        break;
      }

      case "online": {
        const address = safeUrl(state.address);
        const panel = safeUrl(state.panel);
        set(
          el("h3", { text: "Your site is online" }),
          el("div", { class: "pub-addr", text: address ?? String(state.address ?? "") }),
          el("div", { class: "row" },
            address && externalLink("Open site", address, { primary: true }),
            address && copyButton(address, "Copy address"),
            panel && externalLink("Open admin panel", panel),
          ),
          el("details", { class: "pub-details" },
            el("summary", {}, icon("right"), "Use your own domain"),
            el("ol", { class: "pub-domain" },
              el("li", {}, "Open ", el("strong", { text: "Workers & Pages" }), " in Cloudflare."),
              el("li", {}, "Select your site, then open ", el("strong", { text: "Custom domains" }), "."),
              el("li", {}, "Press ", el("strong", { text: "Set up a custom domain" }), " and enter your domain."),
            ),
            el("div", { class: "row" }, externalLink("Open Cloudflare", DASH_SITES, { quiet: true })),
          ),
          el("div", { class: "row" }, button("Update the live site", () => send({ press: "start" }), { quiet: true })),
        );
        break;
      }

      case "problem": {
        const b = state.button ?? { text: "Try again", do: "again" };
        const href = safeUrl(b.href);
        const pressAction = b.do === "signIn" ? "signIn" : b.do === "name" ? "start" : "go";
        set(
          el("h3", { text: "Something needs attention" }),
          el("p", { text: state.says || "Could not finish publishing." }),
          el("div", { class: "row" },
            b.do === "open" && href
              ? [externalLink(b.text || "Open Cloudflare", href, { primary: true }), button("Try again", () => send({ press: "go" }))]
              : button(b.text || "Try again", () => send({ press: pressAction }), { primary: true }),
          ),
          state.detail && el("details", { class: "pub-details" },
            el("summary", {}, icon("right"), "Details"),
            el("pre", { text: state.detail }),
          ),
        );
        break;
      }

      default:
        set(working("One moment…"));
    }
  };

  if (!kept && branch) drawKeepFirst(branch);
  else void startFlow();
}
