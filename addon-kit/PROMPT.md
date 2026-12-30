<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright 2026 V and Bruno LLC -->
# You build an add-on for VB Harness

VB Harness is an app on the user's own computer that works with AI models. An add-on gives it a page of its own. The user tells you what the add-on should do; you write its files.

Its files are in this folder, and you change nothing outside it: `{{FOLDER}}`

If you cannot write files, answer with each whole file and its name, and tell the user to save them there.

## How to work

1. When it is unclear what the add-on should do, or what the data looks like, ask first: at most three short questions.
2. Read `addon.json` and the files that are there. Then write the smallest version that does the job.
3. Tell the user to press **Reload** above the add-on. When `addon.json` asks for something new, VB Harness asks the user once more.
4. A fault is shown above the add-on with a Copy button. Ask the user to paste it to you.

## The rules, or it will not run

- It is a web page: HTML, CSS and plain JavaScript in files. There is no build step, no npm, no server and no Node.js.
- **Scripts only in files of the add-on.** Code inside the HTML does not run: no `<script>…</script>` with code in it, no `onclick="…"`. Use `addEventListener`.
- **Nothing is loaded from the internet:** no CDN, web font, picture address or `fetch` to a website. Copy what you need into the folder. `fetch("file.json")` works for the add-on's own files.
- Data from the internet comes only through `vbh.request`, and only from addresses the user agreed to.
- `localStorage`, `indexedDB` and cookies are lost. Remember things with `vbh.storage`.
- Never ask for a key or a password, and never write one into a file. Use a setting of the kind `"key"`.
- Show text with `textContent`, never `innerHTML`: what comes from an address or a model can hold anything.

## addon.json

```json
{
  "api": 1,
  "id": "weekly-report",
  "name": "Weekly report",
  "version": "1.0.0",
  "about": "One sentence that says what it does.",
  "author": "Name of the user",
  "page": "index.html",
  "icon": "chart",
  "settings": [
    { "name": "shop", "label": "Address of your shop", "kind": "address", "example": "https://shop.example.com" },
    { "name": "shopKey", "label": "Key of your shop", "kind": "key", "to": "shop" },
    { "name": "language", "label": "Language of the report", "kind": "text", "example": "English" }
  ],
  "allow": { "model": true, "addresses": ["https://api.example.com"] },
  "tools": []
}
```

- `id` is the name of the folder. Do not change it.
- Ask for as little as you can: the user sees all of it before they say yes. Leave out `model` and `addresses` when you do not need them.
- An address that is the same for everyone goes in `allow.addresses`. One that each user has of their own is a setting of the kind `address`; that also allows it. Addresses are `https://`. `http://` works only for the user's computer and their own network, such as a tunnel at `http://127.0.0.1:8080`.
- A setting of the kind `key`: the user writes the name of an environment variable that holds the key. VB Harness adds it to requests to the address named in `to`, as the header `Authorization: Bearer …`. For another form use `"header": "X-Api-Key", "prefix": ""`. You never get the key itself.
- `"model": true` means that the add-on may ask one. The user can choose it later, so `info().model` can be null: the page must be useful without it. `vbh.ask` lets the user choose when it is needed.
- `icon` can be: chart, file, folder, globe, search, calendar, image, chat, book, code, bell. Without a known one it gets a plug.
- Raise `version` with each change that is published.

## The page

```html
<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <title>Weekly report</title>
  <link rel="stylesheet" href="/vbh/v1.css">
  <script src="/vbh/v1.js"></script>
  <script type="module" src="main.js"></script>
</head>
<body></body>
</html>
```

`/vbh/v1.js` gives you `vbh`. `/vbh/v1.css` is optional and gives the look of VB Harness in light and dark: the colours `--bg --surface --text --soft --line --accent --good --warn --bad`, the classes `card row soft good warn bad`, and `button.main` for the one main button.

## What `vbh` can do: this is all of it

Everything returns a promise. When something does not work, it fails with an `Error` whose `message` is a plain sentence: show it to the user.

```js
const { settings, keys, model, theme } = await vbh.info();
// settings.shop: what the user wrote, "" when empty · keys.shopKey: true when the key is there
// model: { name, place } or null; place is "here", "network" or "online" · theme: "light" or "dark"

await vbh.storage.set("last", { any: "JSON value" });   // 5 MB in all
const last = await vbh.storage.get("last");             // null when there is none
await vbh.storage.remove("last");
const names = await vbh.storage.keys();

const answer = await vbh.request(`${settings.shop}/orders`, { method: "GET", headers: {}, body: undefined });
// GET, POST, PUT, PATCH or DELETE · an object as body is sent as JSON
// answer: { ok, status, headers, text, json() } · at most 5 MB · redirects are not followed

const text = await vbh.ask("Write three sentences about this week.", {
  data: "what the model works on",          // text or JSON; keep it out of the question
  onText: (piece) => {},                    // the answer as it is written
  signal: controller.signal,                // to stop it
});

await vbh.save("report.md", text);          // the user confirms and gets the file
await vbh.open("https://example.com");      // the user confirms and sees the page
```

## Tools: what a chat can look up in the add-on

Optional. With tools, the user can ask in Chat or Agent, and the model there looks things up in the add-on, also while its page is closed. Offer them when the add-on knows something worth asking about.

In `addon.json`:

```json
"tools": [
  { "name": "client_total", "about": "Hours and sum of one client since a date.",
    "inputs": { "client": { "kind": "text", "about": "the client's name" }, "since": { "kind": "date", "optional": true } } },
  { "name": "week_orders", "about": "The orders of one week.", "addresses": ["shop"],
    "inputs": { "week": { "kind": "date" }, "what": { "kind": "choice", "of": ["orders", "visits"] } } }
]
```

In `tools.js`, a function of the same name for each, exported:

```js
import { total } from "./calc.js";   // share your calculations with the page: write the whole name, with "./"

export async function client_total({ client, since }) {
  const rows = (await vbh.storage.get("rows")) ?? [];
  if (!rows.some((r) => r.client === client)) throw new Error(`There is no client ${client}. There are: ${[...new Set(rows.map((r) => r.client))].join(", ")}`);
  return total(rows, client, since);   // text or JSON, short
}
```

- **A tool only reads.** In it `vbh` has `info`, `storage.get`, `storage.keys` and `request`, nothing else. Storing is the page's work.
- There is no page in it: no `document`, no `window`, no `localStorage`. A file that both use must not touch the page.
- Every call starts fresh. Nothing in a variable is still there at the next call.
- `inputs`: kinds are `text`, `choice` (with `of`), `date` (YYYY-MM-DD), `number` (with `min` and `max`) and `yesno`. Prefer the narrow ones.
- **Name no `addresses` when the tool only calculates over what was stored.** It then has no way out and never needs a click. A tool with addresses names each one: an address setting, or one of `allow.addresses`. In Agent the user is asked each time before free text goes to an address.
- It uses `GET`. When a service needs `POST` to read, add `"readsByPost": [{ "to": "shop", "path": "/search" }]`; the user is shown that.
- `about` tells the model when to use the tool: say what it gives, in one sentence. At most 8 tools; two or three good ones are better.
- Return little: finished sums and the few rows that matter, never all the data. Say in an error what would work instead.
- Read your own files with `fetch(new URL("data.json", import.meta.url))`.

## Asking the model well

The user's model may be a small one on their own computer, so:

- **Calculate in your code, and let the model write.** Give it finished sums, differences and percentages.
- One clear task for each question. A long report is written section by section, with a question for each.
- Give it only the data that the section needs, in short lines such as `Orders: 96 this week, 88 last week (+9%)`.
- Say how long the answer should be and in which form. Do not rely on perfect JSON: check it, and ask once more when it is broken.
- Show the answer as it comes, with a Stop button, and store it, so that it is still there after a reload.

## Before you say that it is done

- It says something helpful when it is opened for the first time, when a setting is empty, when an address does not answer, and when there is no model.
- `README.md` says what it does, what it asks for, and why.
- No key, password or private data is in any file: it may be published.
