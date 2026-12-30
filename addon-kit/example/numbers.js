// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

// Where the numbers come from, and the sums. The page (main.js) and the tool for chats (tools.js) share this file.

export async function load() {
  const { settings } = await vbh.info();
  let numbers;
  if (settings.shop) {
    const answer = await vbh.request(settings.shop);
    if (!answer.ok) throw new Error(`${new URL(settings.shop).host} answered ${answer.status}`);
    numbers = answer.json();
  } else {
    numbers = await (await fetch(new URL("sample.json", import.meta.url))).json(); // a file of this add-on
  }
  if (!Array.isArray(numbers?.rows)) throw new Error('The address must answer like sample.json: { "shop", "week", "rows": [ … ] }');
  return numbers;
}

// The program calculates and the model writes: a small model is bad at sums.
export function change({ thisWeek, lastWeek }) {
  if (!lastWeek) return "new";
  const p = Math.round((100 * (thisWeek - lastWeek)) / lastWeek);
  return `${p > 0 ? "+" : ""}${p}%`;
}

export const inWords = (rows) => rows.map((r) => `${r.what}: ${r.thisWeek} this week, ${r.lastWeek} last week (${change(r)})`).join("\n");
