// SPDX-License-Identifier: LicenseRef-MITNC-1.0
// Copyright 2026 V and Bruno LLC

import { get, go, post } from "./api.js";
import { button, el, icon, problem, working } from "./dom.js";

// Settings, Import chats: from the tools on this computer with one click, or from the file another app's website gives
// out. A file is unpacked here in the page and handed over a few chats at a time; nothing leaves the computer.

const BATCH = 6 * 1024 * 1024;
const TOO_BIG = 15 * 1024 * 1024;
const MANY = 30 * 1024 * 1024 * 1024;

export async function importTab() {
  const { sessions, exports } = await get("/api/import");
  const out = el("div", { class: "stack", "aria-live": "polite" });
  const total = sessions.reduce((n, s) => n + s.count, 0);
  const file = el("input", { type: "file", accept: ".zip,.json", multiple: true, hidden: true, onchange: () => {
    const files = [...file.files];
    file.value = "";
    void run(out, (say) => fromFiles(files, say));
  } });
  const drop = el("section", { class: "item drop", ondragover: (ev) => {
    ev.preventDefault();
    drop.classList.add("over");
  }, ondragleave: () => drop.classList.remove("over"), ondrop: (ev) => {
    ev.preventDefault();
    drop.classList.remove("over");
    void run(out, (say) => fromFiles([...ev.dataTransfer.files], say));
  } }, el("p", { text: `Or from ${names(exports.map((e) => e.label))}: get your export file, then drop it here.` }), el("div", { class: "row" }, button("Choose the file", () => file.click(), { primary: total === 0, icon: "folder" }), file),
  el("details", {}, el("summary", {}, icon("right"), "How to get the file"), ...exports.map((e) => el("p", {}, el("a", { href: e.site, target: "_blank", rel: "noopener noreferrer", text: e.label }), el("span", { class: "faint", text: `  ${e.how}` })))));
  return [
    total > 0 && el("section", { class: "item" }, el("div", { class: "row" }, button("Import my chats", () => run(out, (say) => fromSessions(sessions, say)), { primary: true })),
      el("p", { class: "note", text: `${names(sessions.map((s) => `${s.label} (${s.count.toLocaleString()})`))}, found on this computer.` })),
    out, drop,
    el("p", { class: "note", text: "Everything stays on this computer. Importing again adds only what is new." }),
  ];
}

const names = (list) => new Intl.ListFormat("en-GB", { type: "conjunction" }).format(list);

/** Do an import, show how far it is, then what came of it and the one next step. */
async function run(out, work) {
  if (out.dataset.busy) return;
  out.dataset.busy = "yes";
  const text = el("span");
  const line = working("");
  line.append(text);
  out.replaceChildren(line);
  const say = (now) => { text.textContent = now; };
  say("Reading your chats");
  try {
    const { added, updated, known, skipped = 0 } = await work(say);
    const chats = (n) => `${n.toLocaleString()} ${n === 1 ? "chat" : "chats"}`;
    out.replaceChildren(el("p", { class: "good", text: [added > 0 ? `${chats(added)} imported.` : "Nothing new to import.", updated > 0 && `${chats(updated)} brought up to date.`, known > 0 && `${chats(known)} you already had.`].filter(Boolean).join(" ") }),
      ...(skipped > 0 ? [el("p", { class: "note", text: `${chats(skipped)} too large to import.` })] : []), ...(added + updated > 0 ? [el("div", { class: "row" }, button("See my chats", () => go("find"), { primary: true }))] : []));
    if (added + updated > 0 && out.previousElementSibling?.matches(".item")) out.previousElementSibling.remove(); // done: one next step is left
    go("chats");
  } catch (e) {
    out.replaceChildren(problem(e.message));
  } finally {
    delete out.dataset.busy;
  }
}

const sum = (to, from) => { for (const k of ["added", "updated", "known"]) to[k] = (to[k] ?? 0) + from[k]; };

async function fromSessions(sessions, say) {
  const counts = { added: 0, updated: 0, known: 0 };
  const all = sessions.reduce((n, s) => n + s.count, 0);
  let before = 0;
  for (const s of sessions) {
    for (let from = 0; from !== null;) {
      const r = await post("/api/import/sessions", { id: s.id, from });
      sum(counts, r);
      from = r.next;
      say(`${Math.min(all, before + (from ?? s.count)).toLocaleString()} of ${all.toLocaleString()}`);
    }
    before += s.count;
  }
  return counts;
}

async function fromFiles(files, say) {
  const counts = { added: 0, updated: 0, known: 0, skipped: 0 };
  let done = 0;
  for (const file of files) {
    for await (const text of textsOf(file)) {
      const items = listIn(text, file.name);
      for (const batch of batches(items, () => { counts.skipped += 1; })) {
        sum(counts, await post("/api/import/chats", { items: batch }));
        done += batch.length;
        say(`${done.toLocaleString()} chats read`);
      }
    }
  }
  if (counts.added + counts.updated + counts.known + counts.skipped === 0) throw new Error("There are no chats in this file. Choose the .zip as you downloaded it.");
  return counts;
}

function listIn(text, name) {
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error(`${name} is damaged or was not downloaded completely.`);
  }
  return Array.isArray(data) ? data : Array.isArray(data?.conversations) ? data.conversations : [data];
}

function* batches(items, tooBig) {
  const bytes = new TextEncoder();
  let [batch, size] = [[], 0];
  for (const item of items) {
    const n = bytes.encode(JSON.stringify(item)).length;
    if (n > TOO_BIG) {
      tooBig();
      continue;
    }
    if (size + n > BATCH && batch.length > 0) {
      yield batch;
      [batch, size] = [[], 0];
    }
    batch.push(item);
    size += n;
  }
  if (batch.length > 0) yield batch;
}

// --- the file ---

/** The JSON files with chats in what the user chose. */
async function* textsOf(file) {
  const start = new DataView(await file.slice(0, 4).arrayBuffer());
  if (start.byteLength < 4 || start.getUint32(0, true) !== 0x04034b50) {
    if (/\.html?$/i.test(file.name)) throw new Error("This is the web page version of the export. Choose JSON as the format when you ask for it.");
    yield await file.text();
    return;
  }
  if (file.size > MANY) throw new Error("This file is too large. Unpack it, and choose the .json file with the chats.");
  const entries = await entriesOf(file);
  const chats = entries.filter((e) => /(?:^|\/)conversations(?:-\d+)?\.json$/i.test(e.name));
  const found = chats.length > 0 ? chats : entries.filter((e) => /\.json$/i.test(e.name) && e.name.split("/").length > 1 && e.size > 2);
  if (found.length === 0 && entries.some((e) => /\.html$/i.test(e.name))) throw new Error("This export holds web pages. Choose JSON as the format when you ask for it.");
  for (const e of found) yield await unpack(file, e);
}

/** What a .zip holds, from the list at its end, so the rest of a large file is never read. */
async function entriesOf(file) {
  const broken = new Error(`${file.name} is damaged or was not downloaded completely.`);
  const tail = new DataView(await file.slice(Math.max(0, file.size - 65557)).arrayBuffer());
  let end = tail.byteLength - 22;
  while (end >= 0 && tail.getUint32(end, true) !== 0x06054b50) end -= 1;
  if (end < 0) throw broken;
  const [size, offset] = [tail.getUint32(end + 12, true), tail.getUint32(end + 16, true)];
  if (offset === 0xffffffff) throw new Error("This file is too large. Unpack it, and choose the .json file with the chats.");
  if (offset + size > file.size) throw broken;
  const list = new DataView(await file.slice(offset, offset + size).arrayBuffer());
  const [entries, names] = [[], new TextDecoder()];
  for (let at = 0; at + 46 <= list.byteLength && list.getUint32(at, true) === 0x02014b50;) {
    const [name, extra, comment] = [28, 30, 32].map((n) => list.getUint16(at + n, true));
    if (at + 46 + name > list.byteLength) throw broken;
    entries.push({ name: names.decode(new Uint8Array(list.buffer, at + 46, name)), method: list.getUint16(at + 10, true), packed: list.getUint32(at + 20, true), size: list.getUint32(at + 24, true), at: list.getUint32(at + 42, true) });
    at += 46 + name + extra + comment;
  }
  return entries;
}

async function unpack(file, e) {
  const head = new DataView(await file.slice(e.at, e.at + 30).arrayBuffer());
  if (head.byteLength < 30 || head.getUint32(0, true) !== 0x04034b50) throw new Error(`${file.name} is damaged.`);
  const from = e.at + 30 + head.getUint16(26, true) + head.getUint16(28, true);
  const packed = file.slice(from, from + e.packed);
  if (e.method === 0) return packed.text();
  if (e.method !== 8) throw new Error(`${file.name} is packed in a way that cannot be read. Unpack it, and choose the .json file with the chats.`);
  return new Response(packed.stream().pipeThrough(new DecompressionStream("deflate-raw"))).text().catch(() => { throw new Error(`${file.name} is damaged or was not downloaded completely.`); });
}
