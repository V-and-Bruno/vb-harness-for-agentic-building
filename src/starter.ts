// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

// What a new plain website starts with: a finished design, so a small model fills in words instead of inventing a look.
// The page stays under the size a model may send back whole (rewriteMaxBytes), and one word on <html> changes its colours.

const PAGE = `<!doctype html>
<html lang="en" data-look="warm">
<!-- Looks: warm, fresh, ocean, berry, night. The design is done in style.css: keep the classes, change words, emoji and sections. -->
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>NAME</title>
  <link rel="stylesheet" href="style.css">
</head>
<body>
  <header class="top">
    <a class="logo" href="#">NAME</a>
    <nav><a href="#offer">What we offer</a><a href="#visit">Visit</a></nav>
  </header>
  <section class="hero">
    <div>
      <p class="tag">A few words above the headline</p>
      <h1>A short, bold <em>headline</em></h1>
      <p class="lead">One or two sentences that say what this is and why people love it.</p>
      <p class="actions"><a class="button" href="#offer">See what we offer</a><a class="button quiet" href="#visit">Find us</a></p>
    </div>
    <div class="picture"><span>🌟</span><span>🌿</span><span>☕</span></div>
  </section>
  <section id="offer">
    <h2>What we offer</h2>
    <div class="cards">
      <article class="card"><div class="art">🌟</div><h3>First thing</h3><p>One sentence about it.</p><p class="price">$00</p></article>
      <article class="card"><div class="art">🌿</div><h3>Second thing</h3><p>One sentence about it.</p><p class="price">$00</p></article>
      <article class="card"><div class="art">☕</div><h3>Third thing</h3><p>One sentence about it.</p><p class="price">$00</p></article>
    </div>
  </section>
  <section class="quote"><p>One thing you promise your guests</p></section>
  <section id="visit" class="split">
    <div>
      <h2>Opening hours</h2>
      <table class="hours">
        <tr><th>Monday to Friday</th><td>0 am to 0 pm</td></tr>
        <tr><th>Saturday</th><td>0 am to 0 pm</td></tr>
        <tr><th>Sunday</th><td>Closed</td></tr>
      </table>
    </div>
    <div class="panel"><h3>Come and say hello</h3><p>Where to find you.</p><a class="button" href="#offer">See what we offer</a></div>
  </section>
  <footer><p>NAME</p></footer>
  <script src="app.js"></script>
</body>
</html>
`;

const STYLE = `/* The look of the page. Change the colours with data-look on <html> in index.html, or here. */
:root { --paper: #fff8ef; --card: #ffffff; --ink: #2f1a0e; --soft: #7a6152; --brand: #b4490f; --on-brand: #ffffff; --deep: #4a2410; --glow-1: #ffc27a; --glow-2: #ff9d7a; --glow-3: #ffe3a8; }
[data-look="fresh"] { --paper: #f4faf1; --ink: #14281b; --soft: #55705d; --brand: #1f7a45; --deep: #123d26; --glow-1: #a6e3a1; --glow-2: #f7e08a; --glow-3: #bfeedd; }
[data-look="ocean"] { --paper: #f1f8fd; --ink: #0d2233; --soft: #4f6a7d; --brand: #0b6cb0; --deep: #0a3350; --glow-1: #8fd3ff; --glow-2: #9df0e0; --glow-3: #c9d8ff; }
[data-look="berry"] { --paper: #fff5f9; --ink: #33101f; --soft: #80586a; --brand: #b81f62; --deep: #57123a; --glow-1: #ffa8cd; --glow-2: #ffc3a0; --glow-3: #dcc2ff; }
[data-look="night"] { --paper: #101218; --card: #1a1e28; --ink: #f3f4f8; --soft: #a9b0c0; --brand: #a58bff; --on-brand: #14121f; --deep: #1b1636; --glow-1: #6a48e8; --glow-2: #e0559e; --glow-3: #2f7fd8; }

* { box-sizing: border-box; }
html { scroll-behavior: smooth; }
body { margin: 0; background: var(--paper); color: var(--ink); font: 400 1.125rem/1.65 "Segoe UI Variable Text", "Segoe UI", system-ui, -apple-system, sans-serif; overflow-x: hidden; }
h1, h2, h3, .logo, .quote p, .price { font-family: "Iowan Old Style", "Palatino Linotype", Palatino, Georgia, serif; font-weight: 700; line-height: 1.08; letter-spacing: -0.02em; text-wrap: balance; }
h1 { margin: 0 0 24px; font-size: clamp(2.9rem, 6.6vw, 5.6rem); line-height: 1; }
h1 em { color: var(--brand); }
h2 { margin: 0 0 36px; font-size: clamp(2.1rem, 4vw, 3.3rem); }
h3 { margin: 0 0 8px; font-size: 1.6rem; }
p { margin: 0 0 16px; }
a { color: inherit; }
img { max-width: 100%; border-radius: 24px; }
section { max-width: 1180px; margin: 0 auto; padding: 84px 32px; scroll-margin-top: 72px; }

.top { position: sticky; top: 0; z-index: 5; display: flex; align-items: center; justify-content: space-between; gap: 24px; padding: 18px max(32px, calc(50vw - 558px)); background: color-mix(in srgb, var(--paper) 78%, transparent); backdrop-filter: blur(14px); }
.logo { font-size: 1.5rem; text-decoration: none; }
.top nav { display: flex; flex-wrap: wrap; gap: 28px; }
.top nav a { font-weight: 600; font-size: 1rem; text-decoration: none; }
.top nav a:hover { color: var(--brand); }

.hero { position: relative; display: grid; grid-template-columns: 1.15fr 1fr; align-items: center; gap: 48px; min-height: calc(100vh - 76px); padding-block: 40px 72px; }
.hero::before { content: ""; position: absolute; z-index: -1; inset: -120px calc(50% - 50vw) -90px; mask: linear-gradient(#000 68%, transparent); background: radial-gradient(48% 62% at 78% 38%, color-mix(in srgb, var(--glow-1) 75%, transparent), transparent), radial-gradient(38% 50% at 96% 82%, color-mix(in srgb, var(--glow-2) 70%, transparent), transparent), radial-gradient(42% 52% at 6% 4%, color-mix(in srgb, var(--glow-3) 75%, transparent), transparent); }
.hero > * { animation: rise 0.9s both cubic-bezier(0.2, 0.7, 0.2, 1); }
.hero > :nth-child(2) { animation-delay: 0.15s; }
.tag { display: inline-block; margin-bottom: 22px; padding: 7px 18px; border-radius: 99px; background: color-mix(in srgb, var(--brand) 13%, var(--card)); color: var(--brand); font-size: 0.98rem; font-weight: 700; }
.lead { max-width: 32em; color: var(--soft); font-size: 1.32rem; }
.actions { display: flex; flex-wrap: wrap; gap: 14px; margin-top: 34px; }
.button { display: inline-block; padding: 16px 30px; border-radius: 99px; background: var(--brand); color: var(--on-brand); font-weight: 700; text-decoration: none; box-shadow: 0 12px 28px color-mix(in srgb, var(--brand) 34%, transparent); transition: transform 0.2s, box-shadow 0.2s; }
.button:hover { transform: translateY(-3px); box-shadow: 0 18px 34px color-mix(in srgb, var(--brand) 42%, transparent); }
.button.quiet { background: var(--card); color: var(--ink); box-shadow: 0 6px 20px color-mix(in srgb, var(--deep) 14%, transparent); }

.picture { position: relative; aspect-ratio: 1; }
.picture::before { content: ""; position: absolute; inset: 5%; border-radius: 47% 53% 60% 40% / 45% 42% 58% 55%; background: linear-gradient(145deg, var(--glow-3), var(--glow-1) 45%, var(--glow-2)); box-shadow: 0 50px 90px color-mix(in srgb, var(--deep) 30%, transparent), inset 0 0 70px color-mix(in srgb, var(--card) 55%, transparent); animation: shape 14s ease-in-out infinite alternate; }
.picture span { position: absolute; left: 50%; top: 48%; font-size: clamp(9rem, 19vw, 17rem); line-height: 1; filter: drop-shadow(0 26px 24px color-mix(in srgb, var(--deep) 40%, transparent)); translate: -50% -50%; animation: float 6s ease-in-out infinite alternate; }
.picture span:nth-child(2) { left: 14%; top: 82%; font-size: clamp(4rem, 8vw, 7rem); animation-duration: 4.6s; }
.picture span:nth-child(3) { left: 88%; top: 16%; font-size: clamp(3.6rem, 7vw, 6.2rem); animation-duration: 5.3s; }
.picture span:nth-child(n + 4) { display: none; }

.cards { display: grid; grid-template-columns: repeat(auto-fit, minmax(270px, 1fr)); gap: 28px; }
.card { padding: 18px 18px 26px; border-radius: 30px; background: var(--card); box-shadow: 0 18px 50px color-mix(in srgb, var(--deep) 11%, transparent); transition: transform 0.3s, box-shadow 0.3s; }
.card:hover { transform: translateY(-8px); box-shadow: 0 30px 64px color-mix(in srgb, var(--deep) 19%, transparent); }
.card > :not(.art) { margin-inline: 12px; }
.card p { color: var(--soft); }
.card .price { margin-bottom: 0; color: var(--brand); font-size: 1.7rem; }
.art { display: grid; place-items: center; height: 210px; margin-bottom: 24px; border-radius: 20px; background: radial-gradient(circle at 30% 20%, var(--glow-3), transparent 60%), linear-gradient(140deg, var(--glow-1), var(--glow-2)); font-size: 6.6rem; line-height: 1; filter: saturate(1.04); }
.card:nth-child(3n + 2) .art { background: radial-gradient(circle at 75% 20%, var(--glow-1), transparent 60%), linear-gradient(220deg, var(--glow-2), var(--glow-3)); }
.card:nth-child(3n) .art { background: radial-gradient(circle at 50% 90%, var(--glow-2), transparent 62%), linear-gradient(180deg, var(--glow-3), var(--glow-1)); }

.quote { max-width: none; background: linear-gradient(120deg, var(--deep), color-mix(in srgb, var(--brand) 62%, var(--deep))); color: #ffffff; text-align: center; }
.quote p { max-width: 20em; margin: 0 auto; font-size: clamp(1.9rem, 4vw, 3.1rem); line-height: 1.2; }

.split { display: grid; grid-template-columns: 1.2fr 1fr; gap: 56px; align-items: center; }
.hours { width: 100%; border-collapse: collapse; font-size: 1.2rem; }
.hours th, .hours td { padding: 17px 0; border-bottom: 1.5px solid color-mix(in srgb, var(--ink) 13%, transparent); text-align: left; font-weight: 600; }
.hours td { color: var(--brand); font-weight: 700; text-align: right; }
.panel { padding: 44px 40px; border-radius: 32px; background: linear-gradient(150deg, var(--glow-3), var(--glow-1)); }
.panel h3 { font-size: 2.1rem; }
[data-look="night"] :is(.panel, .art) { color: #ffffff; }
input, textarea, select { width: 100%; margin-bottom: 14px; padding: 15px 18px; border: 1.5px solid color-mix(in srgb, var(--ink) 18%, transparent); border-radius: 16px; background: var(--card); color: inherit; font: inherit; }
:is(input[type="radio"], input[type="checkbox"]) { width: 20px; height: 20px; margin: 0 6px 0 0; padding: 0; accent-color: var(--brand); vertical-align: -4px; }
fieldset { display: flex; flex-wrap: wrap; gap: 10px 22px; margin: 0 0 14px; padding: 0; border: 0; }
legend { margin-bottom: 8px; padding: 0; }
button.button { border: 0; font: inherit; font-weight: 700; cursor: pointer; }
footer { padding: 36px 32px; color: var(--soft); text-align: center; }

@keyframes rise { from { opacity: 0; transform: translateY(34px); } }
@keyframes float { from { transform: translateY(9px) rotate(-3deg); } to { transform: translateY(-13px) rotate(4deg); } }
@keyframes shape { to { border-radius: 58% 42% 44% 56% / 52% 58% 42% 48%; } }
@supports (animation-timeline: view()) { .card, .quote p, .split > * { animation: rise both linear; animation-timeline: view(); animation-range: entry 0% entry 55%; } }
@media (max-width: 820px) { .hero, .split { grid-template-columns: 1fr; } .hero { min-height: 0; } .picture { max-width: 420px; width: 100%; margin: 0 auto; } section { padding: 60px 22px; } }
@media (prefers-reduced-motion: reduce) { html { scroll-behavior: auto; } *, *::before { animation: none !important; transition: none !important; } }
`;

/** Words of the starter page that mean nothing on a finished one. */
export const SAMPLE_WORDS = ["A few words above the headline", "A short, bold", "One or two sentences that say", "First thing", "Second thing", "Third thing", "One sentence about it",
  "$00", "One thing you promise", "0 am to 0 pm", "Where to find you"];

/** @returns whether a home page is the starter as it was, with nothing written in it yet */
export const isUntouched = (page: string): boolean => SAMPLE_WORDS.every((words) => page.includes(words));

// Part of the new website's own checks: a build that leaves sample words behind is not done.
const CHECK = `// Fails while the page still has sample words of the starter. An untouched starter passes. Delete this file, and its name
// in package.json, when you do not need it any more.
import { readFileSync } from "node:fs";

const SAMPLES = ${JSON.stringify(SAMPLE_WORDS)};
const lines = readFileSync("index.html", "utf8").split("\\n");
const has = (words) => lines.some((l) => l.includes(words));
const left = SAMPLES.every(has) ? [] : lines.flatMap((l, i) => SAMPLES.filter((s) => l.replaceAll("10 am", "").includes(s)).map((s) => \`index.html:\${i + 1}: sample words are still there: "\${s}". Write real words, or remove that part.\`));
for (const l of left) console.log(l);
process.exitCode = left.length > 0 ? 1 : 0;
`;

/** "morning-crumb" as people write it: "Morning Crumb" */
const titled = (name: string): string => name.split(/[-_.]+/).filter(Boolean).map((w) => w[0]!.toUpperCase() + w.slice(1)).join(" ") || name;

/** @returns the files of a new plain website, by path. A project's name has no character that HTML reads as its own. */
export function starterFiles(name: string): Record<string, string> {
  return {
    "index.html": PAGE.replaceAll("NAME", titled(name)),
    "style.css": STYLE,
    "app.js": "// Ready for your changes.\n",
    "check-page.mjs": CHECK,
    "package.json": `${JSON.stringify({ name, private: true, scripts: { check: "node --check app.js && node check-page.mjs" } }, null, 2)}\n`,
  };
}
