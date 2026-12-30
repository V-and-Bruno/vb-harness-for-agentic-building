// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

import { get, post } from "./api.js";
import { differs } from "./differs.js";
import { announce, button, confirmed, el, icon, menu, problem } from "./dom.js";

// What Agent would change, as a card under its answer. Nothing happens before "Do it", and "Undo" puts it back.

const FEW = 8;
const SIGNS = { make: "plus", change: "edit", move: "folder", bin: "trash" };
const folderOf = (path) => path.slice(0, path.lastIndexOf("/") + 1);
const nameOf = (path) => path.slice(path.lastIndexOf("/") + 1);
const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;

/** "Rename 14, make 1, put 3 in the bin" */
export function describe(steps) {
  const isRename = (s) => s.kind === "move" && folderOf(s.from) === folderOf(s.to);
  const parts = [["make %", (s) => s.kind === "make"], ["change %", (s) => s.kind === "change"], ["rename %", isRename], ["move %", (s) => s.kind === "move" && !isRename(s)], ["put % in the bin", (s) => s.kind === "bin"]]
    .map(([words, test]) => [words, steps.filter(test).length]).filter(([, n]) => n > 0).map(([words, n], i) => words.replace("%", i === 0 ? plural(n, "file") : n));
  const text = parts.length < 2 ? parts.join("") : `${parts.slice(0, -1).join(", ")} and ${parts.at(-1)}`;
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/** @param root the one folder that all of the list is in: it says nothing on every row */
function where(s, root) {
  const inside = (path) => (path.startsWith(root) ? path.slice(root.length) : path);
  const folderOf = (path) => inside(path).slice(0, inside(path).lastIndexOf("/") + 1);
  if (s.kind !== "move") return el("span", { class: "path", title: s.from ?? s.to }, el("i", { text: folderOf(s.from ?? s.to) }), nameOf(s.from ?? s.to));
  const stays = folderOf(s.from) === folderOf(s.to);
  return el("span", { class: "path", title: `${s.from} → ${s.to}` }, el("i", { text: folderOf(s.from) }), nameOf(s.from), el("b", { text: " → " }), !stays && el("i", { text: folderOf(s.to) }), stays || nameOf(s.from) !== nameOf(s.to) ? nameOf(s.to) : "");
}

/** @param isFresh the answer it belongs to has just been written: only then does Quick go ahead */
export function changesCard(id, isFresh = false) {
  const node = el("section", { class: "changes-card", "aria-label": "Changes to your files" });
  const chosen = new Set();
  let all = null;
  let isLong = false;

  const act = (what) => async () => {
    try {
      all = await post(`/api/agent/changes/${id}/${what}`, what === "do" ? { steps: [...chosen] } : {});
      announce({ do: "The changes were made.", undo: "The changes were undone.", drop: "Nothing was changed." }[what] ?? "");
      draw();
    } catch (e) {
      node.append(problem(e.message));
    }
  };

  /** Whether the user ticks this one: in Careful all of them, in Balanced what is taken away or changed inside. */
  const needsYes = (s) => all.care === "careful" || (all.care !== "quick" && (s.kind === "bin" || s.kind === "change"));

  const row = (s) => {
    const roots = new Set(all.steps.flatMap((x) => [x.from, x.to]).filter(Boolean).map((path) => path.slice(0, path.indexOf("/") + 1)));
    const root = roots.size === 1 ? [...roots][0] : "";
    const waits = all.state === "waiting";
    const box = waits && el("input", { type: "checkbox", "aria-label": `${describe([s])}: ${s.from ?? s.to}`, onchange: () => {
      if (box.checked) chosen.add(s.n);
      else chosen.delete(s.n);
      drawFoot();
    } });
    if (box) box.checked = chosen.has(s.n);
    const line = [box, icon(s.state === "failed" ? "alert" : SIGNS[s.kind]), where(s, root)];
    const notes = [s.why && el("small", { class: s.state === "failed" ? "bad" : null, text: `${s.state === "failed" ? "Not done: " : ""}${s.why}` }), s.unfound.length > 0 && el("small", { class: "check", text: `Please check: ${s.unfound.join(", ")} ${s.unfound.length === 1 ? "is" : "are"} in no file` })];
    if (s.next === null) return el("li", { "data-state": s.state }, el("div", { class: "line" }, line), notes);
    const inside = el("div", { class: "both" });
    const text = el("details", { ontoggle: async () => {
      if (!text.open || inside.childElementCount > 0) return;
      const { before, after } = await get(`/api/agent/changes/${id}?step=${s.n}`).catch((e) => ({ before: null, after: e.message }));
      inside.replaceChildren(...differs(before, after ?? "").slice(0, 400).map((l) => el("div", { "data-sign": l.sign, text: `${l.sign} ${l.text}` })));
    } }, el("summary", { class: "line" }, line, icon("right", "turns")), inside);
    // A tick is no wish to open the text.
    box && box.addEventListener("click", (ev) => ev.stopPropagation());
    if (waits && needsYes(s)) text.open = true;
    return el("li", { "data-state": s.state }, text, notes);
  };

  const foot = el("div", { class: "row" });
  const count = (state) => all.steps.filter((s) => s.state === state).length;
  function drawFoot() {
    if (all.state === "waiting") {
      const go = button(chosen.size === all.steps.length ? "Do it" : `Do ${chosen.size} of ${all.steps.length}`, act("do"), { primary: true });
      go.disabled = chosen.size === 0;
      return foot.replaceChildren(go, button("Not now", act("drop"), { quiet: true }), el("span", { class: "note", text: all.steps.some((s) => needsYes(s) && !chosen.has(s.n)) ? "Tick what may be done. You can undo it." : "You can undo this." }));
    }
    if (all.state === "stopped") return foot.replaceChildren(button("Finish it", act("do"), { primary: true }), button("Undo", act("undo"), { icon: "back", quiet: true }));
    if (all.state !== "done" || all.forgotten || count("done") === 0) return foot.replaceChildren();
    const keeps = all.steps.filter((s) => s.state === "done" && (s.kind === "bin" || s.kind === "change"));
    const more = keeps.length > 0 && button("", () => menu(more, [{ label: "Delete for good", icon: "trash", danger: true, detail: `${plural(keeps.length, "file")} kept for undo`, action: async () => {
      if (await confirmed("Delete these files for good?", `${plural(keeps.length, "file")} that Agent put in the bin or changed ${keeps.length === 1 ? "is" : "are"} kept as ${keeps.length === 1 ? "it was" : "they were"}. Without them there is no undo.`, "Delete for good", true)) await act("forget")();
    } }], { right: true }), { icon: "more", quiet: true, "aria-label": "More" });
    foot.replaceChildren(...[button("Undo", act("undo"), { icon: "back" }), more].filter(Boolean));
  }

  function draw() {
    const titles = { doing: "At work:", undoing: "Putting back:", stopped: "The harness stopped halfway:", dropped: "Not done:", replaced: "A newer list took its place:", undone: "Undone:" };
    const [done, failed, left] = [count("done"), count("failed"), count("left")];
    const words = describe(all.steps);
    const title = all.state === "waiting" ? `${words}?` : all.state === "done" ? `Done: ${done} of ${all.steps.length - left}${failed > 0 ? `, ${failed} not` : ""}` : `${titles[all.state]} ${words.charAt(0).toLowerCase()}${words.slice(1)}`;
    // What failed, and what takes or changes something, is never below the fold.
    const weight = (s) => (s.state === "failed" ? 0 : ["bin", "change", "make", "move"].indexOf(s.kind) + 1);
    const steps = all.steps.filter((s) => s.state !== "left").sort((a, b) => weight(a) - weight(b));
    const least = Math.max(FEW, steps.filter((s) => weight(s) < 3).length);
    const few = steps.length <= least + 3 ? steps.length : least;
    const isOver = ["dropped", "replaced", "undone"].includes(all.state);
    const list = el("ul", {}, (isLong ? steps : steps.slice(0, few)).map(row));
    node.dataset.state = all.state;
    node.replaceChildren(...[el("h3", { text: title }), all.state === "stopped" && el("p", { class: "note", text: `${done} of ${all.steps.length - left} are done. Nothing is lost: finish it, or put it back.` }), isOver ? el("details", {}, el("summary", { class: "note", text: "Show the list" }), list) : list,
      !isLong && steps.length > few && !isOver && button(`Show all ${steps.length}`, () => {
        isLong = true;
        draw();
      }, { quiet: true, icon: "down" }), foot].filter(Boolean));
    drawFoot();
  }

  void get(`/api/agent/changes/${id}`).then((now) => {
    all = now;
    for (const s of all.steps) if (!needsYes(s)) chosen.add(s.n);
    draw();
    if (isFresh && all.care === "quick" && all.state === "waiting") void act("do")();
  }, (e) => node.append(el("p", { class: "note", text: e.message })));
  return node;
}
