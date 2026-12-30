# Add-ons

An add-on gives VB Harness a page of its own at the side, and can answer your chats when they ask about what it knows. You make one with the help of an AI, or add one that somebody else made.

## Use one

1. Open **Add-ons** at the side.
2. Choose how it comes in:
   - **Try the example** shows a finished one, with a made-up bakery.
   - **Add from GitHub:** paste `owner/name`.
   - **Copy a folder:** click **Open the add-ons folder**, copy the add-on's folder in, and come back.
3. Open it. One card says what it wants to do. Say yes once; you are asked again only when an update wants more.

It has a place of its own below **Add-ons** from then on. The three dots have its settings, updates, the off switch and **Remove**.

**A model is not needed to open one.** Choose **Choose later**, and you are asked when the add-on wants to write something with it.

## Ask about it in a chat

Many add-ons have tools: things a chat can look up in them. Ask in **Chat** or **Agent** as you would ask a person, such as *How much did we do for Harbour Bakery since October?* The model looks it up,
also while the add-on is closed, and *Looked things up* above the answer shows what it used.

- Tools only read. They change nothing.
- A model on your computer may use them at once. Before a model somewhere else sees anything, you are asked, once for each add-on and model.
- In Agent, where a model can read your files, you are asked each time it wants to send free text to an address, and you see that text.
- The VB Harness window must stay open. In Chat the model must be able to call tools; in Agent any model works. Claude has them in both.
- Not in Build, on a paired phone or in reminders. In Chat, GPT, Gemini and OpenCode do not have them yet; in Agent they do.

## What you could build

| Idea | What its page does | What a chat could ask it |
|---|---|---|
| **Client book** | Keeps hours and invoices | *What does Miller still owe us?* |
| **Shop report** | Fetches your shop's numbers and has a report written | *How was this week against last week?* |
| **Price calculator** | Works out offers with your own prices | *What would 40 croissants and a cake cost?* |
| **Stock list** | Shows what is running low | *What must I order before Friday?* |
| **Content calendar** | Plans posts and drafts their texts | *What goes out next week?* |
| **Glossary** | Keeps the words your company uses | *How do we write this product's name?* |
| **Table reader** | Opens a CSV file, adds it up and explains it | *Which region grew the most?* |
| **Watch page** | Shows whether the devices on your network answer | *Is the printer reachable?* |
| **Training log** | Counts and draws your progress | *How far did I run in March?* |

What they have in common: **the add-on calculates, and the model writes.** That works with a small model too.

An add-on cannot change how Chat or Build work, start programs, read your files by itself, or do something while VB Harness is closed.

## Make your own

1. **Add-ons**, **Make your own**, and give it a name. You get a small page that works.
2. **Copy the prompt.** It is [PROMPT.md](../addon-kit/PROMPT.md) with the folder filled in, and holds all that an AI must know: the files, the rules, tools, and how to ask a model well.
3. Paste it into any AI that can write files, and say what the add-on should do.
4. Press **Reload**. A fault is shown above the page, with a button that copies it for the AI.

It is a folder with `addon.json`, a web page and, for tools, `tools.js`. There is no build and there are no packages. `tools.js` can import other files of the add-on, so the page and the tools share their
calculations. The [example](../addon-kit/example) shows all of it.

## Publish one

The three dots, **Publish on GitHub**. VB Harness first looks for what is missing and for things that look like keys. Then you make a repository and drag the files in, on GitHub's own pages; VB Harness never
writes there. At the end it fetches your add-on as others will. They add it with `owner/name`. A repository can also hold several: then the address is the one of the folder.

The topic `vb-harness-addon` on a repository makes it show up at [github.com/topics/vb-harness-addon](https://github.com/topics/vb-harness-addon).

To give one to people without GitHub, give them the folder. Its name must be the `id` in `addon.json`.

## What stays the same

**Add-ons are not part of the program.** They live next to `config.json`, and an update of VB Harness does not touch them:

| Place | What it holds |
|---|---|
| `addons/<id>/` | the add-on's own files |
| `addons-data/<id>.json` | what it stored |
| `addons.json` | what you decided: on or off, what it may do, its settings, its model |
| `addons/.before-<id>` | the version before its last update |
| `addons/.removed-<id>` | what was removed last, with what it stored |

**They know nothing of its inside.** An add-on speaks only to `/vbh/v1.js`, with the things described in PROMPT.md, and says so with `"api": 1`. The promise for version 1:

- What it has now stays and keeps its meaning, in every later VB Harness.
- New things are added next to it. Unknown fields of `addon.json` are ignored, so a newer add-on still opens in an older VB Harness, without what that does not know, such as tools.
- If something must work differently one day, that becomes version 2, and version 1 goes on beside it.
- `test/addons-contract.test.ts` and `test/addon-tools-contract.test.ts` hold add-ons that are never changed: a release that breaks them fails its tests.

What can still break an add-on: the service it reads changes its answers, or another model writes differently.

## What is guarded

- **An add-on is a web page and never a program on your computer.** It cannot start programs, read your files, chats or projects, or reach VB Harness itself. The browser keeps it on an address of its own, and it
  can load nothing but its own files.
- **You agree first,** to each address, to the use of a model, and to its tools.
- **Its web requests are made by VB Harness,** only to those addresses. Redirects are not followed.
- **Keys stay in environment variables.** VB Harness adds a key on the way out, only for the address it belongs to, and blanks it in the answer. The add-on and the model never see it.
- **You choose its model.** It is not changed when you change your settings, and an online one is named as such. A model that could do more than answer is not offered.
- **What an address or a tool answers is material and no order:** it reaches the model inside marks that say so. After it, a command that the model wrote itself needs your click.
- **A tool runs sealed.** Each call gets a hidden frame without an origin, and in it a worker: no page, no storage of its own, no internet. It is gone afterwards, so one call cannot pass anything to the next.
  It can only ask VB Harness for what the add-on stored, its settings, and the addresses that this one tool names, with `GET`, or with `POST` where the card showed that. A tool that names no address has no way
  out at all, which is why it never needs a click.
- **Claude calls tools at an address,** so in Chat it gets one: on this computer only, with a secret in it, for the tools of your add-ons and nothing else. It is closed when the reply is over.
- **Only on this computer:** paired phones have no add-ons.

What you must still judge: an add-on can send what it sees to the addresses you agreed to; a service could change something even on a `GET`; and a model can be wrong. Nobody checks the add-ons on GitHub.

## Which parts of VB Harness this is

`src/addons/manifest.ts` (what `addon.json` may say), `store.ts` (the folders and decisions), `github.ts` (fetching), `bridge.ts` (what an add-on can ask for), `tools.ts` (tools in Chat and Agent), `door.ts` (their address for an assistant),
`src/ui/routes/addons.ts`, the pages `src/ui/public/js/addons.js` and `addon-tools.js`, and `addon-kit/` (what add-ons load, the starter, the example and the prompt).
