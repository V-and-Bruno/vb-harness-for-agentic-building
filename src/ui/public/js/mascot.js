// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

import { el } from "./dom.js";

// The mascot: a small builder in a harness that does what the model is doing. Its movements are in app.css and use only
// transform and opacity, or the drawing of a line. The words next to it say the same, so screen readers skip it.

const arm = (d, c = "") => `<g class="${c}"><path class="arm a" d="${d}"/><path class="arm b" d="${d}"/></g>`;
const eyes = (dx = 0, dy = 0, c = "") => `<g class="${c}"><g class="eye"><ellipse cx="${51+dx}" cy="${60+dy}" rx="4.4" ry="5.8" fill="#1a1c24"/><ellipse cx="${70+dx}" cy="${60+dy}" rx="4.4" ry="5.8" fill="#1a1c24"/><circle cx="${52.6+dx}" cy="${57.6+dy}" r="1.6" fill="#fff"/><circle cx="${71.6+dx}" cy="${57.6+dy}" r="1.6" fill="#fff"/></g></g>`;
const happy = `<path class="o n" stroke-width="3" d="M46 61q5-7 10 0M65 61q5-7 10 0"/>`;
const mouth = {smile:`<path class="o n" d="M57 69q3.5 3.6 7 0"/>`,flat:`<path class="o n" d="M58 70h5"/>`,o:`<ellipse cx="60.5" cy="70.5" rx="2.4" ry="3" fill="#1a1c24"/>`,wide:`<path class="o" fill="#fff" d="M54 67.5h13q-1.5 8-6.5 8t-6.5-8z"/>`};
const body = (face) => `<path class="o" fill="url(#coat)" d="M43 97q-5 8 5 8t7-7zM66 98q-1 7 7 7t6-8z"/><g class="phones"><path class="n" stroke="#1a1c24" stroke-width="8" d="M39 58C37 24 85 24 83 58"/><path class="n" stroke="#ffd15c" stroke-width="3.6" d="M39 58C37 24 85 24 83 58"/><rect class="o" x="31" y="51" width="10" height="18" rx="5" fill="#ffd15c"/><rect class="o" x="81" y="51" width="10" height="18" rx="5" fill="#ffd15c"/></g>
<path class="o" fill="url(#coat)" d="M38 62C38 44 48 37 61 37C75 37 84 46 83 63L81 88C80 98 74 101 60 101C46 101 40 98 39 88Z"/>
<path class="n" stroke="#1a1c24" stroke-width="5" stroke-linejoin="round" d="M39.5 76L60 91L82 76"/><rect class="o" x="55" y="85" width="11" height="9" rx="2.5" fill="#ffd15c"/>
<ellipse cx="44.5" cy="68" rx="3.6" ry="2.2" fill="#ff6fae" opacity=".75"/><ellipse cx="76.5" cy="68" rx="3.6" ry="2.2" fill="#ff6fae" opacity=".75"/>${face}`;
const shadow = (c = "") => `<ellipse class="${c}" cx="61" cy="108" rx="25" ry="3.5" fill="#000" opacity=".22"/>`;

/** One drawing for each thing a model does. */
const POSES = {
  write: () => shadow()+`<g class="all">${body(eyes(0,2.5)+mouth.smile)}</g>`+arm("M42 80Q32 88 41 95","tap")+arm("M80 80Q90 88 81 95","tap2")+`<path class="o" fill="#333845" d="M41 79h42l-3 25H38z"/><path d="M57 87h10l-2 9H55z" fill="url(#coat)"/><g>${[["#ff93c9",92,34,20,0],["#a98cff",97,42,15,.35],["#62c4ff",97,50,20,.7],["#46c07f",92,58,13,1.05]].map(([c,x,y,w,d]) => `<rect class="grow" data-delay="${d}" x="${x}" y="${y}" width="${w}" height="4.5" rx="2.2" fill="${c}"/>`).join("")}</g>`,
  review: () => shadow()+`<g class="nod">${body(eyes(0,1,"look")+mouth.smile)}</g>`+`<path class="o" fill="#fff" d="M39 80h43v26H39z"/><path class="o" fill="#c98f5a" d="M52 76.5h17v6.5H52z"/>${[88,94.5,101].map((y,i) => `<path d="M56 ${y}h18" stroke="#b9bdc9" stroke-width="2.8" stroke-linecap="round"/><path class="n draw" pathLength="1" data-delay="${i*.7}" d="M45 ${y}l2.2 2.4 4.2-5" stroke="#1fa463" stroke-width="2.8" stroke-linecap="round" stroke-linejoin="round"/>`).join("")}`+arm("M40 79Q29 83 36 92")+arm("M81 79Q93 83 86 92"),
  search: () => shadow()+`<g class="lean">${body(eyes()+mouth.o)}${arm("M42 80Q33 84 34 92")}<g class="roam"><path d="M84 73L95 87" stroke="#1a1c24" stroke-width="9" stroke-linecap="round"/><path d="M85 74L94 86" stroke="#ffd15c" stroke-width="4.5" stroke-linecap="round"/><circle class="o" cx="74" cy="60" r="16" fill="#dff3ff" data-width="4"/><ellipse cx="73" cy="60" rx="7.5" ry="9.5" fill="#1a1c24"/><circle cx="76" cy="56" r="3" fill="#fff"/><path d="M63 53q3-6 9-7" class="n" stroke="#fff" stroke-width="2.5" stroke-linecap="round"/>${arm("M80 82Q87 97 95 88")}</g></g>`,
  think: () => shadow()+`<g class="all">${body(eyes(2.5,-3)+mouth.flat)}</g>`+arm("M42 82Q36 90 44 94")+arm("M82 84Q84 92 76 86L68 76")+`<g class="float"><circle cx="87" cy="37" r="2.8" class="o" fill="#fff"/><circle cx="92" cy="30" r="4" class="o" fill="#fff"/><path class="o" fill="#fff" d="M88 20q-7-1-6-8t9-6q3-7 11-5t9 7q7 1 6 7t-8 6q-4 5-10 1-6 4-11-2z"/>${[92,100,108].map((x,i) => `<circle class="pulse" data-delay="${i*.25}" cx="${x}" cy="12.5" r="2.5" fill="#7a5cf0"/>`).join("")}</g>`,
  read: () => shadow()+`<g class="all">${body(eyes(0,3.5,"look")+mouth.smile)}</g>`+`<path class="o" fill="#7a5cf0" d="M29 78q17-5 32 3 15-8 32-3v26q-17-4-32 3-15-7-32-3z"/><path class="o" data-width="1.6" fill="#fff" d="M33 77q15-3 28 5v21q-13-7-28-4zM89 77q-15-3-28 5v21q13-7 28-4z"/><path d="M38 83q9-1 17 3M38 89q9-1 17 3M84 83q-9-1-17 3M84 89q-9-1-17 3" class="n" stroke="#b9bdc9" stroke-width="2.2" stroke-linecap="round"/><path class="o flip" data-width="1.6" fill="#f1ecff" d="M61 82q12-9 25-7v20q-13-1-25 8z"/>`+arm("M40 80Q29 84 31 93")+arm("M82 80Q93 84 91 93"),
  test: () => shadow()+`<g class="all">${body(`<path d="M39 58h44" stroke="#1a1c24" stroke-width="5"/><rect class="o" x="42" y="51" width="18" height="17" rx="7" fill="#d9f6ff"/><rect class="o" x="62" y="51" width="18" height="17" rx="7" fill="#d9f6ff"/>`+eyes()+`<path class="o n" d="M57 73q3.5 3 7 0"/>`)}</g>`+arm("M42 82Q34 88 38 95")+arm("M80 82Q88 88 94 80")+`<g class="shake"><path class="o" fill="#fff" d="M92 46h12v13l10 20q2 6-4 6H86q-6 0-4-6l10-20z"/><path fill="#46c07f" d="M88 71h20l4 9q1 3-2 3H86q-3 0-2-3z"/><circle cx="94" cy="76" r="2" fill="#c9f7dc"/><circle cx="102" cy="78" r="1.5" fill="#c9f7dc"/><path class="o" d="M90 46h16" data-width="4"/></g>${[[95,40,0],[101,42,.6],[98,38,1.2]].map(([x,y,d]) => `<circle class="rise" data-delay="${d}" cx="${x}" cy="${y}" r="3" fill="#46c07f"/>`).join("")}`,
  plan: () => shadow()+`<g class="all">${body(eyes(3,-1)+mouth.smile)}</g>`+arm("M42 82Q34 88 38 95")+`<path class="o" fill="#2f6fe0" d="M82 28l34-3-4 44-34 3z"/><path d="M90 27l-4 44M99 26.5l-4 44M108 25.5l-4 44M81 40l34-3M80 51l34-3M79 62l34-3" stroke="#fff" opacity=".22" stroke-width="1.2"/><circle cx="86" cy="62" r="3" fill="#ffd15c"/><path class="n draw" pathLength="1" d="M86 62q3-14 11-11t11-14" stroke="#fff" stroke-width="3" stroke-linecap="round"/><path d="M104 32l7 7M111 32l-7 7" stroke="#ff93c9" stroke-width="3.5" stroke-linecap="round"/>`+`<g class="roam">${arm("M80 82Q92 86 95 74")}<path class="o" fill="#ffd15c" d="M92 76l5-16 5 2-5 16z"/><path fill="#1a1c24" d="M97 60l3-5 2 7z"/></g>`,
  fix: () => shadow()+`<g class="all">${body(eyes(2.5,2)+mouth.flat)}<path class="o" fill="#ffd15c" d="M39 48q1-19 22-19t23 19z"/><path class="o" fill="#ffc02e" d="M34 47h54q3 6-3 6H37q-6 0-3-6z"/><path class="o" fill="#ffe08e" d="M56 47l1-19h8l1 19z"/></g>`+arm("M42 82Q34 88 38 95")+`<path class="o" fill="#9aa0ae" d="M89 88l4-7h8l4 7-4 7h-8z"/><g class="turn">${arm("M80 82Q86 74 92 66")}<path class="o" fill="#dfe3ea" d="M89 80l-3-22q-7-4-5-12l6 5 5-1 2-6q7 4 4 12l3 21q7 1 7 8l-4 6-3-8h-8l-2 8q-6-4-2-11z"/></g>${["M110 74l6-5","M113 84h7","M109 95l6 5"].map(d => `<path class="spark" d="${d}" stroke="#ffb42e" stroke-width="3.5" stroke-linecap="round"/>`).join("")}`,
  ask: () => shadow()+`<g class="all">${body(eyes(0,-1)+mouth.o)}</g>`+arm("M42 78Q27 70 25 56","wave")+`<g class="float"><path d="M94 52v34" stroke="#1a1c24" stroke-width="7.5" stroke-linecap="round"/><path d="M94 52v34" stroke="#c98f5a" stroke-width="3.5" stroke-linecap="round"/><path class="o" fill="#fff" d="M80 16h34l-5 37H75z"/><path class="n" d="M89 29q1-6 7-6t6 6-7 7v4" stroke="#7a5cf0" stroke-width="4.5" stroke-linecap="round" stroke-linejoin="round"/><circle cx="94" cy="47" r="2.7" fill="#7a5cf0"/>${arm("M81 82Q88 84 94 76")}</g>`,
  finish: () => shadow("shade")+`<g class="jump">${arm("M42 78Q28 70 26 52")}${arm("M80 78Q94 70 97 52")}${body(happy+mouth.wide)}</g>${[[18,"#ff93c9",0],[36,"#ffd15c",.7],[56,"#62c4ff",1.3],[74,"#46c07f",.4],[92,"#a98cff",1],[108,"#ff93c9",1.6]].map(([x,c,d]) => `<path class="fall" data-delay="${d}" fill="${c}" d="M${x} 14h7l-2 5h-7z"/>`).join("")}`,
};

const COAT = `<defs><linearGradient id="coat" x1="0" y1="0" x2="1" y2="1"><stop stop-color="#ff93c9"/><stop offset=".5" stop-color="#a98cff"/><stop offset="1" stop-color="#62c4ff"/></linearGradient></defs>`;
let drawn = 0;

const SVG = "http://www.w3.org/2000/svg";

/** Make the nodes of a drawing above, element by element like the icons: the page never hands text to an HTML parser. */
function build(drawing) {
  const root = document.createElementNS(SVG, "svg");
  root.setAttribute("viewBox", "22 8 96 104");
  let at = /** @type {Element} */ (root);
  for (const [, close, tag, attributes, empty] of drawing.matchAll(/<(\/?)([a-zA-Z]+)([^>]*?)(\/?)>/g)) {
    if (close) {
      at = at.parentElement ?? root;
      continue;
    }
    const node = document.createElementNS(SVG, tag);
    for (const [, name, value] of attributes.matchAll(/([\w-]+)="([^"]*)"/g)) node.setAttribute(name, value);
    at.append(node);
    if (!empty) at = node;
  }
  return root;
}

/** @param {string} action */
function pose(action) {
  const id = `coat-${drawn += 1}`; // each drawing has its own colours: one that is hidden would take them from the others
  const svg = build(`${COAT}${POSES[action]()}`.replaceAll("coat", id));
  for (const node of /** @type {any} */ (svg.querySelectorAll("[data-delay], [data-width]"))) {
    if (node.dataset.delay) node.style.animationDelay = `${node.dataset.delay}s`;
    if (node.dataset.width) node.style.strokeWidth = node.dataset.width;
  }
  return svg;
}

/** Long enough to see what it does: a model can change its step several times a second. */
const SHOWN_MS = 700;

/** @returns {{ node: HTMLElement, act: (action: string) => void }} act changes what it does, without a jump */
export function mascot(action = "think") {
  const node = el("div", { class: "mascot", "aria-hidden": "true", "data-act": action }, pose(action));
  let [now, next, since] = [action, action, performance.now()];
  let timer = null;
  const change = () => {
    timer = null;
    if (next === now) return;
    now = next;
    since = performance.now();
    node.dataset.act = now;
    for (const old of node.querySelectorAll(".leaving")) old.remove();
    const old = node.firstElementChild;
    old.classList.add("leaving");
    setTimeout(() => old.remove(), 200);
    const fresh = pose(now);
    fresh.classList.add("coming");
    node.append(fresh);
  };
  return { node, act: (to) => {
    if (POSES[to] === undefined) return;
    next = to;
    if (to === "ask" || to === "finish") { // the user should see these at once
      clearTimeout(timer);
      change();
    } else timer ??= setTimeout(change, Math.max(0, SHOWN_MS - (performance.now() - since)));
  } };
}

const STAGES = { intake: "test", map: "search", plan: "plan", "plan.check": "review", "task.gather": "read", "task.implement": "write", "task.apply": "write", "task.gates": "test", "task.fix": "fix", "task.commit": "write",
  integration: "test", final_review: "review" };
/** @type {[RegExp, string][]} */
const TOOLS = [[/^(?:read_file|list_dir|list_files)/, "read"], [/^(?:search|find)/, "search"], [/^(?:edit|write|append)_file/, "write"], [/^view_diff/, "review"], [/^run_/, "test"], [/^ask_user/, "ask"], [/^ask_model/, "think"], [/^finish/, "review"]];

/** What the mascot does at a step of a build, or for a tool the model uses. */
export function actionOf(stage, tool = "") {
  const byTool = TOOLS.find(([use]) => use.test(tool))?.[1];
  if (stage === "task.fix" && (byTool === undefined || byTool === "write")) return "fix";
  return byTool ?? STAGES[stage] ?? (stage?.startsWith("review.") ? "review" : "think");
}

export const ACTIONS = Object.keys(POSES);
