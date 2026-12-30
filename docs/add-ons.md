# Add-ons

An add-on gives VB Harness a page of its own. It is a folder with `addon.json` and a web page. [PROMPT.md](../addon-kit/PROMPT.md) explains all that one can do, in a form you can give
to an AI; the app copies it with the folder filled in (**Add-ons**, the three dots, **Copy the prompt for an AI**). This page is about what stays the same and what is guarded.

## What stays the same

**Add-ons are not part of the program.** They live next to `config.json`, and an update of VB Harness does not touch them:

| Place | What it holds |
|---|---|
| `addons/<id>/` | the add-on's own files |
| `addons-data/<id>.json` | what it stored |
| `addons.json` | what you decided: on or off, what it may do, its settings, its model |
| `addons/.before-<id>` | the version before its last update |
| `addons/.removed-<id>` | what was removed last, with what it stored |

**They know nothing of its inside.** An add-on speaks only to `/vbh/v1.js`, with the six things described in PROMPT.md, and says so with `"api": 1`. The promise for version 1:

- What it has now stays and keeps its meaning, in every later VB Harness.
- New things are added next to it. Unknown fields of `addon.json` are ignored, so a newer add-on can still run in an older VB Harness as long as its `api` is known.
- If something must work differently one day, that becomes version 2, and version 1 goes on beside it.
- `test/addons-contract.test.ts` holds an add-on written for version 1. That add-on is never changed: a release that breaks it fails its tests.

What can still break an add-on: the service it reads changes its answers, or another model writes differently.

## What is guarded

- **An add-on is a web page and never a program on your computer.** It cannot start programs, read your files, chats or projects, or reach VB Harness itself. The browser keeps it on an
  address of its own, and it can load nothing but its own files.
- **You agree first,** to each address and to the use of a model. When an update asks for more, you are asked again.
- **Its web requests are made by VB Harness,** only to those addresses. Redirects are not followed.
- **Keys stay in environment variables.** VB Harness adds a key on the way out, only for the address it belongs to, and blanks it in the answer. The add-on and the model never see it.
- **You choose its model.** It is not changed when you change your settings, and an online one is named as such. A model that could do more than answer is not offered.
- **What an address answers is material and no order:** it reaches the model inside marks that say so.
- **Only on this computer:** paired phones have no add-ons.

What you must still judge: an add-on can send what it sees to the addresses you agreed to, and a model can be wrong. Nobody checks the add-ons on GitHub.

## Publish one

**Add-ons**, the three dots, **Publish on GitHub**. VB Harness first looks for what is missing and for things that look like keys. Then you make a repository and drag the files in, on GitHub's own
pages; VB Harness never writes there. At the end it fetches your add-on as others will. They add it with `owner/name`. A repository can also hold several: then the address is the one of the folder.

The topic `vb-harness-addon` on a repository makes it show up at [github.com/topics/vb-harness-addon](https://github.com/topics/vb-harness-addon).

## Which parts of VB Harness this is

`src/addons/manifest.ts` (what `addon.json` may say), `store.ts` (the folders and decisions), `github.ts` (fetching), `bridge.ts` (the six things), `src/ui/routes/addons.ts`, the page
`src/ui/public/js/addons.js`, and `addon-kit/` (what add-ons load, the starter, the example and the prompt).
