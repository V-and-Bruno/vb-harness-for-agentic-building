// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

import { app, get, go, post } from "./api.js";
import { $, announce, button, confirmed, dialog, el, icon, menu, problem, working } from "./dom.js";
import { markdown } from "./markdown.js";

// Documentation: a shelf of books, a blank one that opens when it is clicked, and the book that is written before the user's eyes.

let state = { books: [], looks: [], ready: false };
let from = null; // the chat the user came from: its books stand first
let source = null; // the stream of the book that is open
let open = null; // the id of the open book
let shown = null; // the page on the sheet
const live = new Map(); // what is being written, by page

const AUDIENCES = [["both", "Both"], ["users", "People who use it"], ["builders", "People who build on it"]];
const STATES = { writing: "Being written", stopped: "Stopped", failed: "Not finished" };
const still = matchMedia("(prefers-reduced-motion: reduce)");
const view = () => $("view");
const chatName = (id) => app.state.chats?.find((c) => c.id === id)?.title ?? "A chat that is gone";

/** Change the page with the book moving to its new place, where the browser can. */
function turn(draw) {
  if (still.matches || !document.startViewTransition) return draw();
  return document.startViewTransition(draw).finished.catch(() => undefined);
}

/** Open a book: its cover turns on its spine, and the page is there below it. */
async function openWith(face, draw) {
  await draw();
  const page = /** @type {HTMLElement | null} */ (document.querySelector(".open-page :is(.docs-body, .spread)"));
  if (still.matches || !face || !page) return;
  const cover = el("div", { class: "book-cover", "aria-hidden": "true" }, face);
  cover.style.setProperty("top", `${page.offsetTop}px`);
  page.parentElement.append(cover);
  cover.addEventListener("animationend", () => cover.remove());
}

function dress(node, colours, look) {
  const l = state.looks.find((x) => x.id === look);
  for (const mode of ["light", "dark"]) for (const [key, value] of Object.entries(colours[mode])) node.style.setProperty(`--${mode}-${key}`, value);
  node.style.setProperty("--headings", l?.headings ?? "inherit");
  node.style.setProperty("--corner", `${l?.corner ?? 6}px`);
  return node;
}

export async function openDocs({ chat = null, project = null, blank = false } = {}) {
  close();
  from = chat;
  view().replaceChildren(el("div", { class: "col docs" }, working("Opening the shelf")));
  try {
    state = await get("/api/docs");
  } catch (e) {
    return view().replaceChildren(el("div", { class: "col docs" }, problem(e.message)));
  }
  if (blank) return drawBlank(project);
  drawShelf();
}

/** Called when another view takes the place of this one. */
export function close() {
  source?.close();
  [source, open] = [null, null];
  live.clear();
}

// --- the shelf ---

function cover(book) {
  const done = book.pages.filter((p) => p.state === "done").length;
  const node = el("button", { type: "button", class: "book", onclick: () => openWith(node.querySelector(".book-face").cloneNode(true), () => openBook(book.id)) }, el("span", { class: "book-face" },
    book.logo && el("img", { src: `/api/docs/${book.id}/picture?name=${book.logo}`, alt: "" }), el("strong", { text: book.title }), el("span", { text: book.promise })),
  el("span", { class: "book-foot" }, STATES[book.state] ? el("b", { "data-state": book.state, text: book.state === "writing" ? `${STATES.writing}, ${done} of ${book.pages.length || "…"}` : STATES[book.state] }) : `${book.pages.length} pages`,
    " · ", book.chatId === "" ? "built in" : from !== null && book.chatId === from ? "this chat" : chatName(book.chatId)));
  return dress(node, book.colours, book.look);
}

function drawShelf() {
  close();
  const blank = el("button", { type: "button", class: "book blank", onclick: () => openWith(el("div", { class: "book-face" }), () => drawBlank()) }, el("span", { class: "book-face" }, icon("plus"), el("strong", { text: "New documentation" })), el("span", { class: "book-foot", text: "A model writes it, you watch" }));
  const mine = state.books.filter((b) => b.chatId === from);
  const others = state.books.filter((b) => b.chatId !== from);
  view().replaceChildren(el("div", { class: "docs shelf-page" }, el("h2", { text: "Documentation" }),
    from !== null && el("h3", { text: "In this chat" }), el("div", { class: "books" }, blank, (from !== null ? mine : others).map(cover)),
    from !== null && others.length > 0 && [el("h3", { text: "Other documentation" }), el("div", { class: "books" }, others.map(cover))]));
}

// --- the blank book ---

function drawBlank(project = null) {
  const names = app.projects.map((p) => p.name);
  const talks = from !== null && app.state.chats?.some((c) => c.id === from);
  const OWN = Symbol("own words");
  const want = { project: /** @type {any} */ (project ?? (names.length === 1 ? names[0] : talks ? null : names.length === 0 ? OWN : null)), audience: "both", free: false };
  const row = (label, options, key) => {
    const chips = options.map(([id, text]) => el("button", { type: "button", role: "radio", class: "chip choice", "aria-pressed": String(want[key] === id), "aria-checked": String(want[key] === id), onclick: () => {
      want[key] = id;
      for (const [i, c] of chips.entries()) for (const a of ["aria-pressed", "aria-checked"]) c.setAttribute(a, String(options[i][0] === id));
      check();
    } }, text));
    return el("fieldset", { class: "ask-row" }, el("legend", { text: label }), el("div", { class: "chips", role: "radiogroup", "aria-label": label }, chips));
  };
  const free = el("button", { type: "button", role: "switch", class: "toggle", "aria-checked": "false", "aria-label": "Free hand", onclick: () => free.setAttribute("aria-checked", String(want.free = !want.free)) });
  const wish = el("input", { class: "input", placeholder: "Anything it should know? (optional)", "aria-label": "Anything it should know?", maxlength: "2000", onkeydown: (ev) => { if (ev.key === "Enter" && !go_.disabled) go_.click(); } });
  const about = el("textarea", { class: "input", rows: "4", placeholder: "What it is about, and the facts it should hold", "aria-label": "What it is about", maxlength: "20000", oninput: () => check() });
  const go_ = button(state.ready ? "Write it" : "Download and write it", async () => {
    const isOwn = want.project === OWN;
    const book = await post("/api/docs", { ...want, project: isOwn ? null : want.project, ...(isOwn ? { about: about.value } : {}), wish: wish.value, chat: from ?? "", install: true });
    state.books.unshift(book);
    void go("refresh");
    await turn(() => openBook(book.id));
  }, { primary: true });
  const name = el("h1");
  const check = () => {
    const isOwn = want.project === OWN;
    about.hidden = !isOwn;
    go_.disabled = isOwn ? about.value.trim() === "" : want.project === null && !talks;
    name.textContent = isOwn || want.project === null ? "Your documentation" : want.project;
  };
  check();
  view().replaceChildren(el("div", { class: "docs open-page" }, bar(null), el("div", { class: "spread" },
    strip("New documentation"), el("section", { class: "leaf left" },
      row("What is it about?", [...(talks ? [[null, "What we said in this chat"]] : []), ...names.map((n) => [n, n]), [OWN, "Something else…"]], "project"), about,
      row("Who is it for?", AUDIENCES, "audience"), wish,
      el("label", { class: "free" }, free, el("span", {}, el("strong", { text: "Free hand" }), el("small", { text: "The model plans up to 20 pages its own way. For strong models." }))),
      el("div", { class: "row" }, go_), !state.ready && el("p", { class: "note", text: `The first time, the parts for the site are downloaded: ${state.install}. The writing starts at once.` })),
    el("section", { class: "leaf right doc-sheet", "aria-hidden": "true" }, name, el("p", { class: "note", text: "Its first page appears here while it is written." }), [92, 100, 74].map((w) => el("i", { class: "to-come", style: `width: ${w}%` }))))));
}

// --- an open book ---

const bar = (_book, ...more) => el("header", { class: "docs-bar" }, button("All documentation", async () => {
  state = await get("/api/docs").catch(() => state);
  await turn(drawShelf);
}, { icon: "back", quiet: true }), el("span", { class: "grow" }), more);

async function openBook(id) {
  close();
  const book = state.books.find((b) => b.id === id);
  open = id;
  if (book.state === "done") {
    shown = null;
    return drawDone(book);
  }
  drawWriting(book);
  if (book.state === "writing") listen(book);
}

/** The head of the frame, as the finished site has it. */
const strip = (title, promise = "", logo = null) => el("header", { class: "strip" }, logo, el("strong", { text: title }), promise && el("span", { text: promise }));
const logoOf = (book) => book.logo && el("img", { src: `/api/docs/${book.id}/picture?name=${book.logo}`, alt: "" });

const take = (book) => {
  const at = state.books.findIndex((b) => b.id === book.id);
  if (at >= 0) state.books[at] = { ...state.books[at], ...book };
  return state.books[at] ?? book;
};

function listen(book) {
  source = new EventSource(`/api/docs/${book.id}/events`);
  const mine = source;
  const on = (name, use) => source.addEventListener(name, (ev) => { if (open === book.id && source === mine) use(JSON.parse(ev.data)); });
  on("idea", (d) => turn(() => drawWriting(take(d))));
  on("page", (d) => {
    const page = state.books.find((b) => b.id === book.id)?.pages.find((p) => p.name === d.name);
    if (page) Object.assign(page, { state: d.state, marks: d.marks ?? [] });
    if (d.state === "writing") shown = d.name;
    drawContents();
    if (d.state === "done") say(d.good?.length > 0 ? `${page.title}: ${d.good.join(", ")}.` : "");
  });
  on("fresh", (d) => live.set(d.name, ""));
  let timer = null;
  on("text", (d) => {
    live.set(d.name, (live.get(d.name) ?? "") + d.text);
    if (d.name === shown) timer ??= setTimeout(() => { timer = null; drawSheet(); }, 90);
  });
  on("note", () => say("Reading it again, and mending it."));
  on("step", (d) => say(d.text));
  on("over", (d) => {
    mine.close();
    const now = take(d);
    if (now.state === "done") announce(`The documentation of ${now.title} is finished.`);
    void turn(() => (now.state === "done" ? drawDone(now, true) : drawWriting(now)));
  });
}

const say = (text) => { const node = document.querySelector(".docs-say"); if (node) node.textContent = text; };

function drawWriting(book) {
  const busy = book.state === "writing";
  if (!book.pages.some((p) => p.name === shown)) shown = book.pages.find((p) => p.state !== "waiting")?.name ?? null;
  const again = () => async () => {
    take(await post(`/api/docs/${book.id}/go`, { install: true }));
    openBook(book.id);
  };
  const left = el("section", { class: "leaf left" }, !book.promise && busy && working("Looking through the project, and finding the idea"),
    el("ol", { class: "contents" }), el("p", { class: "docs-say", role: "status", text: "" }), book.why && problem(book.why),
    el("div", { class: "row" }, busy ? button("Stop", () => post(`/api/docs/${book.id}/stop`), { icon: "stop", quiet: true }) : button("Go on", again(), { primary: true, icon: "forward" }), !busy && button("Delete", () => remove(book), { quiet: true, icon: "trash" })));
  view().replaceChildren(dress(el("div", { class: "docs open-page" }, bar(book), el("div", { class: "spread" }, strip(book.title, book.promise, logoOf(book)), left, el("section", { class: "leaf right doc-sheet", "aria-live": "off" }))), book.colours, book.look));
  drawContents();
}

function drawContents() {
  const book = state.books.find((b) => b.id === open);
  const list = document.querySelector(".contents");
  if (!book || !list) return;
  if (list.children.length > 0) list.dataset.old = ""; // they come in once
  list.replaceChildren(...book.pages.map((p) => el("li", { "data-state": p.state }, el("button", { type: "button", "aria-current": p.name === shown ? "true" : null, disabled: p.state === "waiting", onclick: () => turnTo(p.name) }, p.state === "writing" ? icon("edit") : p.state !== "done" ? icon("circle") : book.state !== "done" && icon("check"), el("span", { class: "path", text: p.title }), p.marks?.length > 0 && el("small", { title: `Not found in the project: ${p.marks.join(", ")}`, text: `${p.marks.length} to check` })))));
  void drawSheet();
}

const next = (book, page) => {
  const to = book.pages[book.pages.indexOf(page) + 1];
  return to && el("button", { type: "button", class: "next-page", onclick: () => turnTo(to.name) }, el("small", { text: "Next" }), el("strong", { text: to.title }));
};

/** The first page, as the site has it. */
const home = (book) => el("section", { class: "leaf doc-home" }, el("div", { class: "hero-row" }, el("div", {}, el("h1", { text: book.title }), el("p", { text: book.promise }), el("button", { type: "button", class: "start", onclick: () => turnTo(book.pages[0].name) }, "Start reading", icon("right"))), logoOf(book)),
  el("div", { class: "home-cards" }, book.pages.map((p) => el("button", { type: "button", onclick: () => turnTo(p.name) }, el("strong", { text: p.title }), el("span", { text: p.about.replace(/^\p{Ll}/u, (c) => c.toUpperCase()) })))), book.closing && el("p", { class: "b-big", text: book.closing }));

/** A book without its site yet, read here: it looks the same and needs no download. */
const reader = (book) => el("div", { class: "spread" }, el("header", { class: "strip" }, logoOf(book), el("button", { type: "button", class: "home-link", onclick: () => turnTo(null) }, el("strong", { text: book.title })), shown !== null && el("span", { text: book.promise })),
  shown === null ? home(book) : [el("section", { class: "leaf left" }, el("ol", { class: "contents" })), el("section", { class: "leaf right doc-sheet" })]);

async function drawSheet() {
  const book = state.books.find((b) => b.id === open);
  const sheet = document.querySelector(".doc-sheet");
  if (!book || !sheet) return;
  const page = book.pages.find((p) => p.name === shown);
  if (!page) return sheet.replaceChildren(el("p", { class: "note", text: "The first page appears here in a moment." }));
  if (page.state !== "writing") {
    const { text } = await get(`/api/docs/${book.id}/page?name=${page.name}`).catch(() => ({ text: null }));
    if (text !== null && page.state !== "writing") live.set(page.name, text);
  }
  if (open !== book.id || shown !== page.name) return;
  const atEnd = sheet.scrollHeight - sheet.scrollTop - sheet.clientHeight < 80;
  sheet.replaceChildren(...[el("h1", { text: page.title }), el("div", { class: "prose" }, paper(book, live.get(page.name))), page.state === "writing" && ((live.get(page.name) ?? "") === "" ? working(page.files.length > 0 ? `Reading ${page.files.join(", ")}` : "Thinking about this page") : el("span", { class: "doc-pen", "aria-hidden": "true" })), book.state === "done" && next(book, page)].filter(Boolean));
  if (page.state === "writing" && atEnd) sheet.scrollTop = sheet.scrollHeight;
}

const INSIDE = "https://page.invalid/"; // stands for "a page of this book" until its link is made

/** Show another page of the open book; null is its first one. */
function turnTo(name) {
  const wasHome = shown === null;
  shown = name;
  const book = state.books.find((b) => b.id === open);
  if (wasHome !== (name === null) && document.querySelector(".docs.done")) return drawDone(book);
  drawContents();
  document.querySelector(".doc-sheet")?.scrollTo(0, 0);
}

const BLOCKS = { tip: "Tip", note: "Note", caution: "Caution", danger: "Danger", steps: null, cards: null, files: null, big: null };

/** A page the way the site shows it, near enough: its blocks and pictures too. */
function paper(book, text = "") {
  const root = document.createDocumentFragment();
  let [into, lines, fenced] = [/** @type {any} */ (root), [], false];
  const flush = () => {
    if (lines.length > 0) into.append(markdown(lines.join("\n")));
    lines = [];
  };
  for (const l of text.replace(/^#\s+[^\n]*\n/, "").split("\n")) {
    if (/^\s*(?:```|~~~)/.test(l)) fenced = !fenced;
    const begin = fenced ? null : /^:::(\w+)/.exec(l);
    const picture = fenced ? null : /^\s*!\[([^\]]*)\]\(\s*([a-z0-9-]+)(?:\s+"([^"]*)")?\s*\)\s*$/.exec(l);
    if (begin && Object.hasOwn(BLOCKS, begin[1])) {
      flush();
      into = root.appendChild(el("div", { class: `b-${BLOCKS[begin[1]] === null ? begin[1] : "aside"}`, "data-kind": begin[1] }, BLOCKS[begin[1]] && el("strong", { text: BLOCKS[begin[1]] })));
    } else if (into.dataset?.kind === "files" && /^\s*[-*]\s+/.test(l)) {
      const row = el("div", {}, markdown(l.replace(/^\s*[-*]\s+/, "")));
      row.style.paddingLeft = `${(l.length - l.trimStart().length) * 9}px`;
      into.append(row);
    } else if (!fenced && /^:::\s*$/.test(l)) {
      flush();
      into = root;
    } else if (picture && book.pictures[picture[2]]) {
      flush();
      into.append(el("figure", {}, el("img", { src: `/api/docs/${book.id}/picture?name=${picture[2]}`, alt: picture[1] }), picture[3] && el("figcaption", { text: picture[3] })));
    } else lines.push(fenced ? l : l.replace(/(?<!!)\[([^\]]+)\]\((?!https?:|mailto:)([^)\s]*)\)/g, (_, label, to) => {
      const name = to.replace(/^[./]+/, "").replace(/#.*$/, "").replace(/(?:\.mdx?|\/)$/, "");
      return book.pages.some((p) => p.name === name && p.state === "done") ? `[${label}](${INSIDE}${name})` : label;
    }));
  }
  flush();
  for (const a of root.querySelectorAll(`a[href^="${INSIDE}"]`)) {
    const name = a.getAttribute("href").slice(INSIDE.length);
    a.setAttribute("href", "#");
    a.removeAttribute("target");
    a.addEventListener("click", (ev) => {
      ev.preventDefault();
      turnTo(name);
    });
  }
  return root;
}

// --- a finished book ---

function drawDone(book, isFresh = false) {
  const isRead = !book.hasSite;
  const frame = !isRead && el("iframe", { title: `The documentation of ${book.title}`, class: "site" });
  const body = el("div", { class: "docs-body" }, isRead ? reader(book) : frame);
  const show = async () => {
    try {
      const { url } = await post(`/api/docs/${book.id}/open`);
      if (open === book.id) frame.src = `${url}?${Date.now()}`;
    } catch (e) {
      body.replaceChildren(problem(e.message));
    }
  };
  const restyle = async (change) => {
    body.classList.add("busy");
    try {
      drawDone(take(await post(`/api/docs/${book.id}/style`, change)));
    } catch (e) {
      body.classList.remove("busy");
      body.prepend(problem(e.message));
    }
  };
  const looks = el("div", { class: "paints", role: "radiogroup", "aria-label": "Look" }, state.looks.map((l) => dress(el("button", { type: "button", role: "radio", class: "paint", "aria-checked": String(l.id === book.look), title: `${l.name}: ${l.about}`, "aria-label": l.name, onclick: () => restyle({ look: l.id }) }), l.colours, l.id)));
  const more = button("", () => menu(more, [
    { label: isRead ? "Make the website" : "Open in the browser", icon: isRead ? "globe" : "external", detail: isRead ? "With search, ready for any host" : null, action: async () => (isRead ? makeSite(book).then(() => drawDone(book, true)).catch((e) => body.prepend(problem(e.message))) : window.open((await post(`/api/docs/${book.id}/open`)).url, "_blank", "noopener")) },
    !isRead && { label: "Open the website's folder", icon: "folder", detail: "Put it on any host", action: () => post(`/api/docs/${book.id}/folder`) }, { line: true },
    { label: "Delete", icon: "trash", danger: true, action: () => remove(book) }], { right: true }), { icon: "more", quiet: true, "aria-label": "More" });
  view().replaceChildren(dress(el("div", { class: `docs open-page done${isFresh ? " fresh" : ""}` }, bar(book, looks, button("Edit", () => turn(() => drawEdit(book)), { icon: "edit", quiet: true }), button("Save as PDF", () => savePdf(book), { icon: "download", quiet: true }), more), body), book.colours, book.look));
  if (isRead) drawContents();
  else void show();
}

/** The site is made when it is first needed, and its parts are downloaded after the user's yes. @throws when the user says no */
async function makeSite(book) {
  if (book.hasSite) return;
  if (!state.ready && !await confirmed("Download the parts for websites?", `They make the website and the PDF: ${state.install}. It takes about two minutes, and only this one time.`, "Download")) throw new Error("Nothing was downloaded, so there is no website yet.");
  const body = document.querySelector(".docs-body");
  const note = el("p", { class: "making", role: "status" }, working(state.ready ? "Making the website" : "Getting the parts, then making the website"));
  body?.append(note);
  try {
    await post(`/api/docs/${book.id}/open`, { install: true });
    [state.ready, book.hasSite] = [true, true];
    const kept = state.books.find((b) => b.id === book.id);
    if (kept) kept.hasSite = true;
  } finally {
    note.remove();
  }
}

async function savePdf(book) {
  await makeSite(book);
  if (!state.pdf) {
    const { url } = await post(`/api/docs/${book.id}/open`);
    window.open(`${url}print.html`, "_blank", "noopener");
    throw new Error("No Edge or Chrome was found, so the page for printing was opened: choose Print, then Save as PDF.");
  }
  const url = URL.createObjectURL(await post(`/api/docs/${book.id}/pdf`, {}, { bytes: true }));
  el("a", { href: url, download: `${book.title}.pdf` }).click();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

async function remove(book) {
  if (!await confirmed("Delete this documentation?", `"${book.title}" and its pictures are deleted. This cannot be undone. Your project stays as it is.`, "Delete", true)) return;
  await post(`/api/docs/${book.id}/delete`);
  state.books = state.books.filter((b) => b.id !== book.id);
  await turn(drawShelf);
}

// --- changing it ---

const MAX_SIDE = 1800;

/** A picture as the harness takes it. A large photo is made smaller first; an SVG stays as it is. */
async function pictureOf(file) {
  const raw = (blob) => new Promise((done, fail) => {
    const reader = Object.assign(new FileReader(), { onload: () => done(reader.result), onerror: () => fail(new Error(`${file.name} could not be read`)) });
    reader.readAsDataURL(blob);
  });
  if (/svg/i.test(file.type) || /\.svg$/i.test(file.name)) return { name: file.name, data: await raw(file) };
  const bitmap = await createImageBitmap(file).catch(() => { throw new Error(`${file.name} is not a picture this can show`); });
  const scale = Math.min(1, MAX_SIDE / Math.max(bitmap.width, bitmap.height));
  const [width, height] = [Math.round(bitmap.width * scale), Math.round(bitmap.height * scale)];
  if (scale === 1 || /gif/i.test(file.type)) return { name: file.name, data: await raw(file), width: bitmap.width, height: bitmap.height };
  const canvas = new OffscreenCanvas(width, height);
  canvas.getContext("2d").drawImage(bitmap, 0, 0, width, height);
  return { name: file.name, data: await raw(await canvas.convertToBlob({ type: "image/webp", quality: 0.88 })), width, height };
}

const pick = (use) => el("input", { type: "file", accept: "image/*,.svg", multiple: "", onchange: (ev) => use([...ev.target.files]) }).click();

function drawEdit(book) {
  if (!book.pages.some((p) => p.name === shown)) shown = book.pages[0]?.name ?? null;
  const status = el("p", { class: "docs-say", role: "status" });
  const add = async (files, logo = false) => {
    try {
      for (const f of files) {
        status.textContent = `Adding ${f.name}`;
        take((await post(`/api/docs/${book.id}/pictures`, { ...await pictureOf(f), ...(logo ? { logo: true } : { page: shown }) })).book);
      }
      live.delete(shown);
      drawEdit(state.books.find((b) => b.id === book.id));
    } catch (e) {
      status.replaceChildren(problem(e.message));
    }
  };
  const drops = (node, logo) => {
    node.addEventListener("dragover", (ev) => { ev.preventDefault(); ev.stopPropagation(); node.classList.add("over"); });
    node.addEventListener("dragleave", () => node.classList.remove("over"));
    node.addEventListener("drop", (ev) => { ev.preventDefault(); ev.stopPropagation(); node.classList.remove("over"); void add([...ev.dataTransfer.files], logo); });
    return node;
  };
  const wish = el("input", { class: "input", placeholder: "What should be different on this page?", "aria-label": "What should be different on this page?", maxlength: "2000", onkeydown: (ev) => { if (ev.key === "Enter") ask_.click(); } });
  const ask_ = button("Rewrite", async () => {
    if (wish.value.trim() === "") return wish.focus();
    take(await post(`/api/docs/${book.id}/go`, { page: shown, wish: wish.value }));
    openBook(book.id);
  }, { primary: true });
  const byHand = async () => {
    const text = el("textarea", { class: "input hand", spellcheck: "true", "aria-label": "The page" });
    text.value = (await get(`/api/docs/${book.id}/page?name=${shown}`)).text;
    const box = dialog(book.pages.find((p) => p.name === shown).title, text, [button("Cancel", () => box.close()), button("Save", async () => {
      take(await post(`/api/docs/${book.id}/page`, { name: shown, text: text.value }));
      live.delete(shown);
      box.close();
      drawEdit(state.books.find((b) => b.id === book.id));
    }, { primary: true })]);
  };
  const logo = drops(el("button", { type: "button", class: "logo-drop", title: "Drop a logo here, or click to choose one", onclick: () => pick((f) => add(f.slice(0, 1), true)) }, book.logo ? el("img", { src: `/api/docs/${book.id}/picture?name=${book.logo}`, alt: "The logo" }) : "Logo"), true);
  const pictures = Object.entries(book.pictures).map(([name, p]) => el("li", {}, el("button", { type: "button", title: p.alt || "Without a description: people who cannot see it need one", onclick: (ev) => menu(ev.currentTarget, [
    { label: "Describe it", icon: "edit", detail: p.alt || "No description yet", action: () => describe(book, name, p) },
    { label: "Take it out", icon: "trash", danger: true, action: async () => { take(await post(`/api/docs/${book.id}/pictures/change`, { name, remove: true })); live.clear(); drawEdit(state.books.find((b) => b.id === book.id)); } }]) }, el("img", { src: `/api/docs/${book.id}/picture?name=${name}`, alt: p.alt }), !p.alt && icon("alert"))));
  view().replaceChildren(dress(el("div", { class: "docs open-page" }, bar(book, button("Done", () => turn(() => drawDone(state.books.find((b) => b.id === book.id))), { primary: true })), el("div", { class: "spread" },
    strip(book.title, book.promise, logo), el("section", { class: "leaf left" }, el("ol", { class: "contents" }), pictures.length > 0 && el("ul", { class: "pictures", "aria-label": "Pictures" }, pictures), status),
    el("div", { class: "right-side" }, drops(el("section", { class: "leaf right doc-sheet" }), false), el("div", { class: "change" }, wish, ask_, button("Add a picture", () => pick((f) => add(f)), { icon: "image", quiet: true }), button("By hand", byHand, { icon: "code", quiet: true }))))), book.colours, book.look));
  drawContents();
}

function describe(book, name, picture) {
  const input = el("input", { class: "input", maxlength: "200", "aria-label": "What it shows" });
  input.value = picture.alt;
  const box = dialog("What does it show?", el("div", {}, el("p", { class: "note", text: "For people who cannot see it, and for the model that places it." }), input), [button("Cancel", () => box.close()), button("Save", async () => {
    take(await post(`/api/docs/${book.id}/pictures/change`, { name, alt: input.value }));
    box.close();
    drawEdit(state.books.find((b) => b.id === book.id));
  }, { primary: true })]);
}
