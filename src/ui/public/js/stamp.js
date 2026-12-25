// SPDX-License-Identifier: LicenseRef-MITNC-1.0
// Copyright 2026 V and Bruno LLC

import { button, dialog, el } from "./dom.js";

// The logo is stamped on a build when every part of it passed the checks. The build can be shared as a picture, which is
// drawn here and holds nothing about the project unless the user adds it.

const ENDS = "M33.99 0L59.99 0L80.99 55L101.99 0L127.99 0L94 89L68 89ZM211.99 0L237.99 0L225.01 34L241.01 34L253.99 0L279.99 0L246 89L220 89L232.99 55L216.99 55L204 89L178 89Z";
const MIDDLE = "M135.99 0L195.99 0L200.94 8L190.05 36.5L179 44.5L183.94 52.5L173.06 81L162 89L102 89Z";
const HOLES = "M153.97 21L149.01 34L170.01 34L174.97 21ZM140.99 55L136.02 68L157.02 68L161.99 55Z";
const COLORS = ["#ff8ac4", "#a58bff", "#62d6ff"];

/** The stamp, as a button that opens the picture. */
export const stamp = (open) => el("button", { type: "button", class: "stamp", title: "Every piece passed the checks. Click to share this build.", "aria-label": "Every piece passed the checks. Share this build.", onclick: open },
  el("img", { src: "/logo.svg", alt: "", width: 126, height: 53 }));

const [WIDTH, HEIGHT] = [1200, 630];
const LEAN = -0.382;

function paint(canvas, { facts, request, demo, head = demo ? "Demo build." : "Built. Checked.", line = "Every piece passed the checks" }) {
  const g = canvas.getContext("2d");
  const blend = (x1, x2, y2) => {
    const fill = g.createLinearGradient(x1, 0, x2, y2);
    COLORS.forEach((color, i) => fill.addColorStop(i / 2, color));
    return fill;
  };
  const words = (text, x, y, size, color, { weight = 500, lean = false } = {}) => {
    g.save();
    g.translate(x, y);
    if (lean) g.transform(1, 0, LEAN, 1, 0, 0);
    g.font = `${weight} ${size}px Inter, system-ui, sans-serif`;
    g.letterSpacing = lean ? `${size * -0.025}px` : "0px";
    g.wordSpacing = lean ? `${size * 0.09}px` : "0px";
    g.fillStyle = color;
    g.fillText(text, 0, 0);
    g.restore();
  };
  g.reset();
  g.fillStyle = "#14161a";
  g.fillRect(0, 0, WIDTH, HEIGHT);
  // the leaning slab behind the logo
  g.save();
  g.transform(1, 0, LEAN, 1, 0, 0);
  g.fillStyle = "#1d2026";
  g.fillRect(-200, 0, 860, HEIGHT);
  g.fillStyle = blend(660, 690, HEIGHT);
  g.fillRect(660, 0, 16, HEIGHT);
  g.restore();
  g.save();
  g.translate(16, 232);
  g.scale(1.66, 1.66);
  const [all, ends, middle] = [ENDS + MIDDLE, ENDS, MIDDLE + HOLES].map((d) => new Path2D(d));
  g.lineJoin = "round";
  for (const [line, color] of [[26, "#ffffff"], [13, "#14161a"]]) {
    g.lineWidth = line;
    g.strokeStyle = g.fillStyle = color;
    g.stroke(all);
    g.fill(all);
  }
  g.fillStyle = "#ffffff";
  g.fill(ends);
  g.fillStyle = blend(132, 172, 89);
  g.fill(middle, "evenodd");
  g.restore();

  words(head, 640, 176, 68, "#f1f2f4", { weight: 850, lean: true });
  words(line, 618, 236, 30, "#b6bbc4");
  facts.forEach((fact, i) => words(fact, 594 - i * 18, 316 + i * 48, 35, "#f1f2f4", { weight: 650 }));
  if (request) words(request.length > 36 ? `“${request.slice(0, 35).trim()}…”` : `“${request}”`, 558, 424, 28, "#b6bbc4");
  words("VB Harness", 522, 560, 36, "#f1f2f4", { weight: 850, lean: true });
  words(demo ? "vb-harness.vandbruno.net · demo with a scripted model" : "vb-harness.vandbruno.net", 507, 598, 24, "#b6bbc4");
}

/** Show a build, or a week, as a picture to copy or save. about: {facts, request, demo}, and for a week {title, head, line} */
export function share(about) {
  const canvas = el("canvas", { width: WIDTH, height: HEIGHT, class: "share", role: "img", "aria-label": `${about.head ?? "Every piece passed the checks."} ${about.facts.join(". ")}` });
  const asked = el("input", { type: "checkbox", onchange: () => draw() });
  const draw = () => paint(canvas, { ...about, request: asked.checked ? about.request?.replace(/\s+/g, " ").trim() : null });
  draw();
  const picture = () => new Promise((done, fail) => canvas.toBlob((blob) => blob ? done(blob) : fail(new Error("The picture could not be made.")), "image/png"));
  dialog(about.title ?? "Share this build", el("div", { class: "stack" }, canvas, about.request && el("label", { class: "row faint" }, asked, "Also show what I asked for")), [
    button("Save picture", async () => {
      const url = URL.createObjectURL(await picture());
      el("a", { href: url, download: about.head ? "vb-harness-week.png" : "vb-harness-build.png" }).click();
      setTimeout(() => URL.revokeObjectURL(url), 10_000);
    }, { icon: "download" }),
    button("Copy picture", async (b) => {
      const image = await picture();
      try {
        await navigator.clipboard.write([new ClipboardItem({ [image.type]: image })]);
      } catch {
        throw new Error("The picture could not be copied. Save it instead.");
      }
      b.lastChild.textContent = "Copied";
      setTimeout(() => { b.lastChild.textContent = "Copy picture"; }, 1500);
    }, { primary: true })]);
}
