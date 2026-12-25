// SPDX-License-Identifier: LicenseRef-MITNC-1.0
// Copyright 2026 V and Bruno LLC

/** Stands in for VB Scoot: two questions, then the site is ready. Everything else says what it was called with. */
const CLI = `import * as fs from "node:fs";
const [command, ...args] = process.argv.slice(2);
const site = JSON.parse(fs.readFileSync("vbs.json", "utf8"));
const answers = site.answers ?? [];
const stop = (text) => { console.log("STOP " + text); process.exitCode = 1; };
const next = () => console.log(answers.length < 2 ? "Question " + (answers.length + 1) + " of 2" : "The site is ready.");
if (command === "next") next();
else if (command === "answer") {
  const text = args[0] === "--file" ? fs.readFileSync(args[1], "utf8") : args[0];
  if (text === "bad") stop("answer.short\\nWhat: too short");
  else { fs.writeFileSync("vbs.json", JSON.stringify({ ...site, answers: [...answers, text] })); console.log("Saved."); }
} else if (command === "doctor") { // it finds mistakes, and an empty site has none
  if (site.mode === "web" && !fs.existsSync(".dev.vars")) stop("secret.none"); else console.log("All good.");
}
else if (command === "build" && answers.length < 2) stop("site.unfinished");
else if (command === "build") { fs.mkdirSync("dist", { recursive: true }); fs.writeFileSync("dist/index.html", "x"); }
else if (command === "secret") fs.writeFileSync(".dev.vars", args[1] + "=made-here\\n");
else console.log(JSON.stringify([command, ...args]));
`;

export const SCOOT_SITE: Record<string, string> = {
  "vbs.json": '{"mode":"static"}\n', ".gitignore": "node_modules/\ndist/\n.vbs/\n.dev.vars\n", ".dev.vars": 'LOGIN_KEY="hush-hush"\n', "public/photo.png": "png",
  "node_modules/vb-scoot/package.json": '{"name":"vb-scoot","type":"module","bin":{"vbs":"dist/cli.js"}}', "node_modules/vb-scoot/dist/cli.js": CLI,
  "node_modules/.bin/vbs": '#!/bin/sh\nexec node "$(dirname "$0")/../vb-scoot/dist/cli.js" "$@"\n', "node_modules/.bin/vbs.cmd": '@node "%~dp0\\..\\vb-scoot\\dist\\cli.js" %*\r\n',
};
