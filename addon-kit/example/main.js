// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

import { change, inWords, load } from "./numbers.js";

// Fetch numbers, show them, let the model write about them, keep the result. Swap the numbers for your own.
const $ = (id) => document.getElementById(id);
let numbers = null;
let stop = null;

async function show() {
  numbers = await load();
  $("from").textContent = `${numbers.shop}, ${numbers.week}`;
  $("numbers").replaceChildren(table(numbers.rows));
  $("write").disabled = false;
}

// Text goes in as text, never as HTML: what an address answers could hold anything.
function table(rows) {
  const line = (tag, cells) => {
    const tr = document.createElement("tr");
    tr.append(...cells.map((c) => Object.assign(document.createElement(tag), { textContent: c })));
    return tr;
  };
  const node = document.createElement("table");
  node.append(line("th", ["", "This week", "Last week", "Change"]),
    ...rows.map((r) => line("td", [r.what, r.thisWeek, r.lastWeek, change(r)])));
  return node;
}

async function write() {
  const report = $("report");
  stop = new AbortController();
  $("problem").textContent = "";
  report.textContent = "";
  report.hidden = $("stop").hidden = false;
  $("write").disabled = $("save").hidden = true;
  try {
    await vbh.ask("Write a short report about this week for the owner of the shop: what went up, what went down, and one thing to do next. Three short paragraphs of plain text.", {
      data: inWords(numbers.rows),
      onText: (piece) => { report.textContent += piece; },
      signal: stop.signal,
    });
    await vbh.storage.set("report", report.textContent);
  } catch (error) {
    if (!stop.signal.aborted) $("problem").textContent = error.message;
  }
  report.hidden = report.textContent === "";
  $("save").hidden = report.hidden;
  $("stop").hidden = true;
  $("write").disabled = false;
}

async function start() {
  $("write").addEventListener("click", write);
  $("stop").addEventListener("click", () => stop?.abort());
  $("save").addEventListener("click", () => vbh.save("report.txt", $("report").textContent));
  const last = await vbh.storage.get("report");
  if (last) {
    $("report").textContent = last;
    $("report").hidden = $("save").hidden = false;
  }
  await show();
}

start().catch((error) => {
  $("from").textContent = "";
  $("problem").textContent = error.message;
});
