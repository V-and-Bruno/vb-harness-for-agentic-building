# VB Harness

**Say what you want. An AI model builds it in small pieces, and your project's own checks decide what is kept.**

VB Harness is a free desktop app. It works with a model on your own computer, or with a Claude, GPT, Gemini or OpenCode
plan you already have.

[![Video: one click on Start, one sentence typed, the app builds a bakery page in checked pieces, shows the changed lines and previews the page (sample data)](docs/media/intro-preview.webp)](docs/media/intro.mp4)

**Start here:** [download VB Harness](https://github.com/V-and-Bruno/vb-harness-for-agentic-building/archive/refs/heads/main.zip),
unzip it and double-click **Start VB Harness**. It asks before it installs anything that is missing, then opens the app.

- **Checked, not trusted.** A change is kept only when your type check, lint, build and tests pass.
- **Your project is safe.** The work happens on a separate branch. Nothing changes until you keep it.
- **Any model.** Small local models are what it is built for.
- **[VBH Taskmaster](#taskmaster-a-notepad-you-and-your-ai-sessions-share).** One page for what needs doing, shared by you, your
  reminders and your AI sessions. It is on the start screen, next to your progress.
- **[Documentation that writes itself](#documentation-a-book-about-your-project).** Your model writes a whole site about your project while you
  watch, and you save it as a website or a PDF.

[Documentation](https://vb-harness.vandbruno.net) · [How it works](#how-it-works) · [Who makes it](#we-make-unreliable-ai-reliable) · early
development, so expect rough edges.

## Never coded? Build your own website

You describe the website in plain words, a model on your own computer builds it, and **Preview** shows it in your
browser. Setup takes about 30 minutes, once.

[![Video: the ZIP is unzipped, Start VB Harness is double-clicked, one sentence is typed, a small model on the computer builds the page, and Preview shows it](docs/media/first-website-preview.webp)](docs/media/first-website.mp4)

*A real new install and a real build with a small model on a laptop. The 8 minutes of building are sped up, and the two
windows at the start are drawn. The model made up the prices and the quote: read a page before you publish it, and put in your
own.*

1. **Install LM Studio** from [lmstudio.ai](https://lmstudio.ai/). It runs AI models on your computer.
   Pick a video for the next two steps: a [quick LM Studio setup](https://www.youtube.com/watch?v=396Xg5ZSL80), or
   [Web Dev Simplified's friendly intro to running AI locally](https://www.youtube.com/watch?v=UngVdAsQEiU).
2. **Download a coding model** in LM Studio's **Discover** tab (the models come from
   [Hugging Face](https://huggingface.co/models?library=gguf&sort=trending)). Pick one that fits your computer's
   memory; LM Studio marks the ones that fit.
3. **[Download VB Harness](https://github.com/V-and-Bruno/vb-harness-for-agentic-building/archive/refs/heads/main.zip)**
   and unzip it (on Windows, right-click the ZIP →
   **Extract All…**; on a Mac, double-click it).
4. **Double-click Start VB Harness** in the unzipped folder: `Start VB Harness.bat` on Windows,
   `Start VB Harness.command` on a Mac. A small window checks for the two free tools VB Harness needs, Node.js and
   Git. If one is missing it says what it is for and asks before installing it, from the official source: winget on
   Windows, Apple's Command Line Tools and [Homebrew](https://brew.sh/) on a Mac. If it can't install one, it opens
   the official download page. The first start also downloads the app window (about 120 MB, once). Then VB Harness opens
   in a window of its own. Closing that window stops it; if a build is running, it asks first.
5. **In the app:** press the one big button. It starts your model and connects it. Then choose **Make a website**, give it
   a name, and say what it is for ("a page for my bakery with opening hours and a menu…"). When it's done, **Preview**
   shows your site, and **Review changes** shows the code.

**Make a website** uses [VB Scoot](https://github.com/V-and-Bruno/vb-scoot), the way we recommend to build a website. It asks
the model small questions, writes the code itself and checks the site at the end, so a small model on your own computer can
manage.
You can also just type what you want: without VB Scoot, the app starts a plain page by itself, as in the video.

If something is missing, the app says what and usually offers a button that fixes it. Local models make mistakes, so
look over the result before you publish it.

**If your computer warns you about the start file.** It came from the internet, so your computer asks before
running it. That is normal; the steps below are the system's own way to say yes, and nothing is switched off.

- **Windows:** if a blue box says *Windows protected your PC*, choose **More info → Run anyway**. When an installer
  asks *Do you want to allow this app to make changes to your device?*, choose **Yes**. If Smart App Control blocks
  the file and offers no way to run it, start VB Harness from a terminal instead, as described below: Node.js and Git
  are signed programs, so nothing unsigned has to run.
- **Mac:** if it says it can't verify the file is free of malware, choose **Done**, then open **System Settings →
  Privacy & Security**, scroll down and choose **Open Anyway** next to "Start VB Harness.command" (on older macOS,
  right-click the file and choose **Open**). If Terminal asks to access your Downloads or Desktop folder, choose
  **Allow**. Installing Homebrew asks for your Mac password; that is the installer asking, not VB Harness.
- **After installing a tool,** the window may ask you to close it and double-click Start VB Harness again, so the
  computer picks up the new tool.

**Prefer a terminal, or on Linux?** Install [Node.js](https://nodejs.org/) 22.18 or newer and
[Git](https://git-scm.com/downloads) yourself, open a terminal in the unzipped folder and type `npm start`.

## Fastest path

You need [Node.js 22.18+](#requirements), git, and a model server; [LM Studio](https://lmstudio.ai/) or
[Ollama](https://ollama.com/) is the easiest. Then:

```bash
git clone --depth 1 https://github.com/V-and-Bruno/vb-harness-for-agentic-building.git
cd vb-harness-for-agentic-building
npm start
```

There is no install step: `npm start` opens the app in your browser. For the app in its own window, double-click
**Start VB Harness** or run:

```bash
npm ci --prefix desktop    # once: the app window (Electron)
npm run desktop
```

The app shows one thing to do at a time. A running model is connected for you, and the first thing you ask for becomes
its own project. Everything else, such as another server or a plan you already pay for, is under **Other choices** and in
**Settings**.

**Just looking?** **Other choices → Watch a demo** (or `npm start -- demo`) builds a tiny sample project with a scripted model, with a
failed check, its fix and a review, in under a minute. It needs no model and touches none of your files.

If a project is not ready yet (dependencies not installed, a generated folder missing), the app says so above the text
box and offers a button that shows the exact command and runs it once you agree. The one thing it leaves to you is
uncommitted changes: commit or stash them.

> **📱 Use the harness from your phone.** **Settings → Phone** (or `npm start -- ui --lan`) lets a phone on your home
> network chat, start builds and watch progress, while your computer does the work. Read
> [Use it from your phone (LAN mode)](#use-it-from-your-phone-lan-mode) first: it is off by default, needs a pairing
> code, and is for trusted networks only.

Stuck? **Settings → Check and help → Check my setup** (or `harness doctor --repo ../my-site`) lists every reason a
build would not start, each with what to do, without changing anything or asking a model to write.

## Contents

- [Never coded? Build your own website](#never-coded-build-your-own-website)
- [Fastest path](#fastest-path)
- [How it works](#how-it-works)
- [We make unreliable AI reliable](#we-make-unreliable-ai-reliable)
- [Requirements](#requirements)
- [Install](#install)
- [Quick start: the app](#quick-start-the-app)
- [Assistants: Claude, GPT, Gemini and OpenCode](#assistants-claude-gpt-gemini-and-opencode)
- [Documentation: a book about your project](#documentation-a-book-about-your-project)
- [Add-ons: pages of your own](#add-ons-pages-of-your-own)
- [Taskmaster: a notepad you and your AI sessions share](#taskmaster-a-notepad-you-and-your-ai-sessions-share)
- [Skills, tool servers and long chats](#skills-tool-servers-and-long-chats)
- [Points, levels and milestones](#points-levels-and-milestones)
- [Help, settings and shortcuts](#help-settings-and-shortcuts)
- [Use it from your phone (LAN mode)](#use-it-from-your-phone-lan-mode)
- [Run it on an Android phone](#run-it-on-an-android-phone)
- [Quick start: the command line](#quick-start-the-command-line)
- [Projects and workspaces](#projects-and-workspaces)
- [Understanding a run](#understanding-a-run)
- [Cookbook: a landing page](#cookbook-a-landing-page)
- [Using with Claude](#using-with-claude)
- [Building from a Figma design](#building-from-a-figma-design)
- [Configuration](#configuration)
- [Choosing and checking a model](#choosing-and-checking-a-model)
- [Safety model](#safety-model)
- [Evaluation](#evaluation)
- [Troubleshooting](#troubleshooting)
- [Limitations](#limitations)
- [Making work as rewarding as it can be](#making-work-as-rewarding-as-it-can-be)
- [Why TypeScript](#why-typescript)
- [Development](#development)
- [License](#license)
- [Disclaimer](#disclaimer)

## How it works

![How a run works: you ask, the AI plans small pieces, then builds one piece at a time while your tests check it. A piece that fails is tried again. At the end you decide whether to keep it.](docs/media/how-it-works.svg)

### What keeps your project safe

![The AI proposes, code decides. The plan is checked first. Only exact edits are accepted. Your own checks decide when a piece is done. A bug needs proof: a failing test. All checks run again at the end. Your project stays as it is until you say yes.](docs/media/what-keeps-you-safe.svg)

The [safety model](#safety-model) has every rule behind this.

### Step by step

1. **Intake.** The harness checks your repository is clean, creates a git worktree on a new branch
   `harness/<runId>`, detects the stack, and runs your checks once to record a **baseline**. Anything already
   failing there is compared later, not blamed on the model.
2. **Plan.** A planner model splits the request into small tasks (at most 3 files each, by default), each with
   something that can prove it: a gate (type check, lint, tests) or a test it writes. Plans are checked in code:
   missing files, files the request names that no task builds, cycles, tasks that change nothing, tasks too big for the
   model's context. Problems go back to the
   planner. Questions that block the plan are asked to you.
3. **Each task.** The context is packed to fit the model's window: the task's files first, then signatures and
   summaries of the files they import. The model replies with exact search-and-replace edits; edits that do not
   match the file exactly are rejected with the closest lines, and the model gets one retry.
4. **Gates.** Your own commands decide whether a task is done. New errors go back to the model with the source
   around them, for a few fix rounds. A model saying "done" never marks a task done.
5. **Review.** Two independent review passes propose claims; a verifier checks each against the code it can fetch
   (and, for Astro, version-matched docs); a gate in code rejects or abstains on anything not backed by evidence;
   a challenge argues for the code. A surviving claim becomes a **finding** only if a test the harness writes and
   runs fails because of it, and then it becomes a fix task. A separate check goes through your request item by item;
   anything missing skips the verifier and goes straight to that test. Review never blocks a commit on its own.
6. **Report.** Every run ends with `runs/<runId>/report.md`: tasks and commits, gates against the baseline, findings,
   open questions, blocked tasks with their patch, every rejected model output counted by reason, and cost per role.

Your checkout is never changed. The work stays on the `harness/<runId>` branch until you merge it.

## We make unreliable AI reliable

[![A drawing of the idea. Left: crooked and broken bars, the answers of a model. Middle: one bright line, the check. Right: only straight, equal bars](docs/media/reliable.svg)](https://vandbruno.net/services/ai)

**[Tell us what your AI keeps getting wrong.](https://vandbruno.net/services/ai)**

Not by making the model smarter, but by not trusting it. The model may be wrong as often as it likes; a wrong answer
still has to get past code that can say no. Checks don't catch everything, so a person has the last word. You can read
[every rule](#safety-model) and [why we chose it](docs/decisions.md).

None of that is special to writing code. If your AI is good in the demo and wrong in front of customers, it is the same problem.

### A small model, working on VB Harness itself

We gave a local mixture-of-experts model (15B, about 2.5B of it active at a time) one small job on this project: write
the tests for archiving a chat. VB Harness planned it, ran the checks and reviewed the result.

| What | This run |
| --- | --- |
| Result | one new test file, 58 lines |
| Checks | types and guardrails passed; the unit tests showed no new failures |
| Repair rounds | none |
| Model replies | 79, of which 5 were refused by the harness |
| Time on a home PC | 1 hour 24 minutes |

We then broke the archive feature on purpose, and the new test failed, so it does check what it says.

This is one run, on one well-scoped task, and it was slow. It is not a benchmark. An earlier attempt stopped at planning,
and we have not compared the same model with and without VB Harness.

**How much more reliable does it make a local model?** In 22 runs with this kind of model, the harness stopped well
over 100 mistakes before they reached the project. [See the numbers and the misses](https://vb-harness.vandbruno.net/concepts/how-much-more-reliable/).

VB Harness is made by V and Bruno, an engineering and design company. We build tools like this for other businesses:

- **AI you can depend on:** checks, limits and tests around the model you have, or a smaller one that is enough.
- **The product around it:** from the first sketch to the finished app, so that people understand it without a manual.

## Requirements

- **Node.js 22.18 or newer.** It runs the harness as it is, without a build step or any package to install.
- **git.**
- **A model server** with an OpenAI-compatible API, such as `http://127.0.0.1:8080/v1`. A model with at least a
  16K context works; more is better.
- **Your project's own toolchain.** For a website that is usually just its dependencies,
  installed (`npm install`) in the repository you build in.

## Install

```bash
git clone --depth 1 https://github.com/V-and-Bruno/vb-harness-for-agentic-building.git
cd vb-harness-for-agentic-building
npm start -- --version
```

That is all: the harness has no dependencies, so there is no `npm install`.

### The desktop app

**Start VB Harness** (or `npm run desktop`) opens the app in its own window. It is the same app, server and page as in
the browser, with the same rules: it listens on `127.0.0.1` only, and the page is sandboxed as it would be in a browser.
Links to other sites open in your browser. Started from this folder, it uses this folder's `config.json`.

You can also make an installer, for yourself or your team:

```bash
npm ci --prefix desktop
npm run dist --prefix desktop    # the result is in desktop/out/
```

This makes a `.exe` installer on Windows, a `.dmg` on a Mac and an AppImage on Linux. The installed app carries its own
Node.js, so it needs only git, and keeps its files in `VB Harness` in your home folder. Installers you make are not signed, so Windows
and macOS warn before opening them. The Linux version was tested on Ubuntu 24.04
(under Windows, in WSL); the Mac version has not been tested yet.

### The command line

To get the `harness` command used in the
rest of this page, link the folder once:

```bash
npm install
npm run build
npm link
```

`npm install` fetches TypeScript, which `npm run build` needs; nothing it fetches is used at run time.
Without the link, write `node /path/to/vb-harness-for-agentic-building/src/cli/main.ts` wherever this page says
`harness`.

The folder that holds `config.json` is the harness's **home**: `chats/`, `runs/`, `logs/`, `.cache/`, `projects/`
and `workspaces/` are created next to it. All of them are git-ignored. By default it is the folder you start the
harness in, so start it in the same one each time, or name it with `--config`.

**Getting a newer version.** Close VB Harness, [download it](https://github.com/V-and-Bruno/vb-harness-for-agentic-building/releases/latest),
unzip it and copy everything inside the new folder into your old one, choosing **Replace**. Chats, projects and settings
stay. If you cloned it with Git, run `git pull` instead. The app tells you when there is a newer version.

**Coming from a Ruby version (0.x)?** Pull the new version and run `npm start` in the same folder. The config, chats,
projects and finished runs are read as before. A run that was still going when you updated asks for `--accept-changes`
before it continues. You can uninstall Ruby if nothing else needs it.

## Quick start: the app

Double-click **Start VB Harness**, or run `harness` to use it in the browser at `http://127.0.0.1:4567/`. The app opens on
the text box. The first time, it asks you to choose a model.

[![Video: the welcome screen, one click on Start, then the demo build running to the end (sample data)](docs/media/first-run-preview.webp)](docs/media/first-run.mp4)

![The start page: "What should we build?", your next tasks from Taskmaster with your progress below them, and the text box with Chat and Build, and the model](docs/media/app-home.png)

**The screen has three parts.** On the left, your chats, with a mark on
one that is building, waits for you or stopped (Ctrl+B hides this part). In
the middle, the conversation. On the right, once a build has changed something, the code. Drag its edge to make
it wider; **×** closes it.

### 1. Connect a model

If exactly one model is running when you first open the app, it is connected for you. **Settings → Models** lists what
runs on this computer. **Use** picks a model; the harness then finds out what it can
do and shows it in one line, for example "48K context · JSON mode: yes · tools: yes · thinking can be turned off".

![The welcome screen: one Start button, and the model it will use](docs/media/app-welcome.png)

- **LM Studio:** **Start** starts its server, **Load a downloaded model** loads one (after unloading the others, so
  two models never fill your memory at once), and **Free the memory** unloads everything.
- **Ollama:** type a model's name and choose **Download**.
- **Another server:** enter its OpenAI-compatible address and, if it needs a key, the *name* of the environment
  variable that holds the key, never the key itself.
- **Plan with it** next to a second model lets that one plan and review, while the first writes the code.

![Settings, Models: the model in use, your own plans, and the model servers on this computer](docs/media/app-connect-a-model.png)

### 2. Chat

**Chat** is for questions and planning. It changes no files. Replies stream in; when the model thinks first, its
thoughts fold away above the reply, and a click opens them. **Build this** under a reply puts it in the text box,
switched to **Build**, for you to edit and send: nothing starts until you do.

- With a model that calls tools, the chat can look through one project: it can list, read and search the files git
  tracks, and nothing else. Files that look like secrets stay out of its reach, and what it looked at is listed above
  the reply. What it reads goes to your model server, so you choose the project; by default there is none.
- Drag files anywhere onto the page, paste them, or use the **+** button: pictures (for models that see them), PDF, Word, PowerPoint,
  Excel and CSV files, and any text file. The page takes the words out of them, the model gets those, and the files stay as they are.
  How much of a long file fits depends on the model's memory; the chat says when a part is cut. Files that look like keys or passwords are refused.
- Name a file in your own words ("the spring-prices PDF in my Downloads") and the app offers to attach it. The model never opens a file
  of yours by itself: nothing is read until you click.
- A Figma link you type is opened for you, with [your `FIGMA_TOKEN`](#building-from-a-figma-design).
- A long chat fills the model's context. The earlier turns are summed up by themselves when it is
  [80% full](#skills-tool-servers-and-long-chats); `/compact` does it at once, and `/clear` empties the chat.
- Click the model's name to [hand the chat over](#assistants-claude-gpt-gemini-and-opencode) to another one.

![A chat: a question about a menu, two assistants asked for help, and the answer (sample data)](docs/media/app-chat.png)

**Already have chats somewhere else?** **Settings → Import chats** brings over the sessions Claude Code and Codex keep on this
computer with one click, and the export files of Claude, ChatGPT and Gemini. Importing again adds only what is new, and
everything stays on your computer.

### 3. Build

Say what you want with the text box on **Build**. Without a project, the app makes a plain HTML one, named after what you
asked for; to work on code you have, pick or add a project first. The card in the chat then says, in plain
words, what is happening ("Writing code", "Running your checks", "Fixing what the checks found") and ticks off each
piece as it is done. If something needs your answer, the card asks it.

**Details** on the card holds the rest: which checks ran, how many answers were rejected and why, and, in agent mode,
what the agent did, with a box to send it a note. Catching bad output is the harness doing its job; none of it
reaches your code.

A stopped or failed build says why in one sentence, keeps what was finished, and offers **Continue** or **Try again**.

![A finished build: three pieces ticked off with their points, the VBH stamp and the Review changes button](docs/media/app-build.png)

### Agent: your files, answered and sorted

**Agent** answers from files outside your projects: PDFs, Word, Excel and PowerPoint files, tables and text. It can also sort them, name them after what is
in them, and write a summary or a table.

1. Choose **Agent** next to Chat and Build, and ask, such as *Which of these invoices are over 500?* or *Sort these scans by month.*
2. Choose the folder it works in. The next chat begins there again.
3. It lists, finds and reads what it needs. The answer names the files. Numbers and quotes that are in no file are listed below it, so you can
   check them.

- **You decide on every change.** What it would like to do comes as a list: other names and places, files for the bin, new text files, and changes in text
  files, with before and after. Nothing happens until you click **Do it**, and you can take single files off.
- **Undo puts everything back,** also days later. What was binned or changed is kept until you delete it for good yourself. A file you changed since is left
  alone. If the computer stops halfway, the card offers to finish or to undo.
- **It writes plain text only** (such as .txt, .md and .csv), never programs, and does not change code projects: **Build** does that, with checks.
- **How careful it is, is your choice.**
  - *Careful:* you approve every change, file by file.
  - *Balanced:* it asks before it changes files, and again for each delete, overwrite or command.
  - *Quick (not recommended):* files change without asking, and you can undo it. With a model other than Claude or GPT it warns you first. A
    command of its own still asks, as described below.
- **Outside the folder it sees names only.** When it needs something from elsewhere, it can look up where a file with that name is. Before it opens that
  place, it asks you. Your yes counts for the chat.
- **Keys stay hidden.** Hidden files, password stores and keys are never listed or read, and lines such as
  `password: …` are blanked.
- **With a model that is not on your computer, the line under the box says so:** what it reads is sent there.
- **It can run a few safe commands**, such as disk space, the largest files or files that are there twice. They are written in the harness and only
  look.
- **It can write a command of its own when nothing else will do.** The model must take the risk, and you see what the command is for, what it does and its
  code. It runs once, after your click.

  > **Warning: this is an escape hatch.** Such a command is not held to the folders you opened, can go online, and is not covered by Undo. Nobody
  > checked it. A file someone else wrote can hold a hidden order for the model, so say yes only to what you asked for.
  >
  > `"ownCommands": true` in `assistants.json` (Claude, GPT, Gemini and OpenCode) skips the click only while the chat holds nothing but your own
  > words. Once the model has seen a file, a list, a picture or any result, it must ask. What you paste counts as your words. Take the
  > setting out to be asked every time.

- For now Agent works with Claude, OpenCode and models from a server such as LM Studio. GPT and Gemini cannot be held to answering only, so they are not offered.
- Paired phones do not have Agent.

### 4. Look at the changes, and edit them

**A build whose every piece passed the checks gets the VBH stamp.** Click it to copy or save the build as a picture. The
picture shows numbers only, unless you choose to add what you asked for.

**Preview** shows the result, and **Keep it** adds it to your project. **Review changes** opens the panel on the right. The bar at its top says whether the result passed its checks, with the
button for the next step:

- **Changes** shows every changed file, line by line: what was added in green, what was removed in red, and the part of a line
  that differs is marked.
- **Files** shows the whole project as the build left it. Open a file and type: **Save** (or Ctrl+S) records your edit
  on the build's own branch, as its own commit.
- **Run checks** runs your project's checks again, over everything, including what you edited.
- **Summary** is the [report](#understanding-a-run).

![A finished build: the pieces ticked off and the VBH stamp in the chat, and beside it every changed line](docs/media/app-changes.png)

All of this happens in the build's separate copy. Your project has none of it until you add it: **Keep changes** asks once more and
adds the build to your project. The same as a command is there too (`git merge harness/RUN_ID`), if you prefer the terminal. If you
don't want the result, there is nothing to undo.

![The Files tab: the files of a sample bakery site, with one page open in the editor](docs/media/app-editor.png)

The app only listens on `127.0.0.1`, refuses other host names, and needs a per-start token for every change.

### Appearance

**Settings → Look** follows your computer's light or dark setting, or stays on one. Each has four ready-made colour
sets (Original, Black, Midnight and Ember; Original, Paper, Sky and Clay), and you can pick your own; the app warns you when text gets hard to read. The fonts ship with the
harness, so the app loads nothing from the internet. The choice is saved in `appearance.json` next to `config.json`.

![The same build in the light look](docs/media/app-light.png)

![Settings, Look: Automatic, Light or Dark, and the four dark colour sets](docs/media/app-appearance.png)

## Assistants: Claude, GPT, Gemini and OpenCode

If you already pay for an AI plan, you can use it here next to your own models. **Settings → Assistants** lists the four
tools, says which are installed and signed in, offers **Install** (after confirming the exact `npm install -g` command)
when a tool is missing, and connects one with a click.

| Assistant | The tool it uses | Sign in with | Shows its limits |
| --- | --- | --- | --- |
| Claude | [Claude Code](https://code.claude.com/docs/en/setup) | `claude auth login` | 5 hours and 7 days |
| GPT | [Codex CLI](https://developers.openai.com/codex/cli) | `codex login` | 5 hours and 7 days |
| Gemini | [Gemini CLI](https://geminicli.com/docs/get-started/installation/) | `gemini` | no: the tool does not report them |
| OpenCode | [OpenCode](https://opencode.ai/docs/) | `opencode auth login` | no: only on its website |

[![Video: a question in a chat, two other AIs asked for help, the chat handed over to Claude, and the 5-hour and 7-day limits (sample data)](docs/media/recording-preview.webp)](docs/media/recording.mp4)

![Settings, Assistants: how much of the 5-hour and 7-day limits is used, the model, and who may ask it (sample data)](docs/media/app-assistants.png)

- **Hand a chat over, and set how hard it thinks.** Click the model's name to open the tabbed model picker (`Local` and your
  connected assistants) with the five-level **Thinking** bar (`Off`, `Low`, `Medium`, `High`, `Max`). Switching models hands
  the whole conversation over; changing only the thinking level applies to that model and is remembered for it. When a model
  fails or reaches its limit, buttons under the message hand the chat to one that can go on.
  ![One chat, two models: the first answered with help from two assistants, then the chat was handed to Claude, which wrote the code (sample data)](docs/media/app-hand-over.png)

- **Models can ask each other.** Turn on **Other models may ask it**, and any model in a chat can send a question to that
  assistant, up to four in one reply, all at the same time. It works between all of them, your own models too. In Build,
  models do this with **Agent** on. Every question and answer is shown above the reply.
- **See your limits.** Slanted bars at the bottom of the left side show how much of the 5-hour and the 7-day limit is used.
  They turn amber at 70% and red at 90%. Looking them up uses no tokens. A dashed bar means the tool does not say.
- **Build with one.** Builds keep using your own model until you choose **Use for builds**. An assistant then plans, writes
  and reviews; your checks still decide.

You sign in with each tool itself, so the harness never sees a password or key. The tools are started with fixed arguments
that let them read and answer, not write. If you pick a project, an assistant reads a copy of its last commit, without
files that look like secrets and without the project's own settings for that tool, which could start programs. What you send
goes to that tool's company, under your plan with them. One difference: GPT's tool may read by running commands, inside its
own sandbox that cannot write files.

Everything the harness knows about a tool is in [`assistants.json`](assistants.json). Claude has been tested with the real tool.
Pictures you add to a chat go to every assistant whose model sees them: tested with Claude, and with OpenCode 1.14 and two of its models. For GPT
and Gemini they follow the tools' source code and documentation, untested. OpenCode 1.1, 1.14, 1.19 and 2.4 were run with a stand-in model that asked for commands, writes and files outside the
folder: all were refused. Older ones ignore the limits, so the harness does not use them. GPT and Gemini follow their makers' documentation and were tested with stand-ins only, so please
[tell us](https://github.com/V-and-Bruno/vb-harness-for-agentic-building/issues) if one does not answer.

## Documentation: a book about your project

Open **Documentation** from the sidebar, click **New documentation**, and the blank book opens. Say who it is for and choose **Write it**. The
model finds a title and a look, plans the pages, and writes them while you watch. You can also start from a finished build, with
**Write its documentation**, or from what was said in a chat.

What you get is a real website, made with [Starlight](https://starlight.astro.build): pages, search, light and dark, and it works on phones.

- **Eight looks.** The model picks one that suits the project. Click another, and the site changes.
- **Your pictures and SVGs.** Choose **Edit** and drop a picture on a page, or on the logo's place. An SVG is cleaned of everything that could run.
- **Change it.** Say what should be different on a page, or write by hand.
- **Save as PDF** keeps the links: the contents and links between pages lead to the right place inside the file. It uses the Edge or Chrome that is
  on your computer.
- **Take the website with you.** **…**, then **Open the website's folder**: it is ready for any host.

**Checked, not trusted.** Every page is compared with your project. Names of files and commands that are not in it go back to the model once. What still
cannot be found is marked **to check** in the contents, so read those pages with care. The check does not see whether an explanation is right.

The first time, about 235 MB of fixed versions are downloaded into VB Harness's own folder, after your click. That needs Node.js 22.23.4 or newer.
Your project is only read, and each book belongs to one chat. VB Harness's own documentation is on the shelf from the start: it is your copy, so try
the looks on it, or delete it. Paired phones do not have Documentation.

## Add-ons: pages of your own

An add-on gives VB Harness a new page, and answers your chats when they ask about what it knows. Open **Add-ons** at the side: make your own with the
help of an AI, add one from GitHub, or copy its folder in and say yes once. Updates leave add-ons and their data alone.

What they can do, with ideas and how to build one: **[the add-ons guide](docs/add-ons.md)**, also in the app under **Documentation**.

## Taskmaster: a notepad you and your AI sessions share

**VBH Taskmaster** is one page for what needs doing. Open it from the sidebar. Write on it as in any notepad; it saves itself. The buttons
at the top make headings, bold and italic text, tickets to tick off, bullets and numbers. Typing `# `, `- `, `1. ` or
`[] ` at the start of a line does the same.

Every chat also has a list of its own: open **Design** beside the chat and pick the **Tasks** tab. It becomes a list on the same page with
your first task. On the Taskmaster page, **All** shows everything, and each list has a tab.

<img src="docs/media/taskmaster.png" alt="Taskmaster: requests of two other sessions with Approve and Decline, above the page they want to change" width="760">

**On the start screen** you see your next four tasks, above your progress. Tick one off, add one, or click one to put it in the
text box, ready to build. Your next reminder and the requests that wait for you show there too.

Other AI sessions can use the same page. Click **…**, **Share with another AI session**, then **Copy invitation**, and paste it into the other
session. It can then read your page and ask for changes.

**Others change nothing until you approve it.** Each request waits above the page, with who asks, why, and the exact lines that
would go and come. A number in the sidebar says how many wait. There is no command that approves: only the app does, on the
computer itself.

### Auto-accept for models you trust

Tired of approving? Click **Auto-accept** and tick who you trust: a provider with all its models, or only some of them. Nobody is
ticked at first.

<img src="docs/media/taskmaster-trust.png" alt="Auto-accept changes: one tick for my models on this computer, one for an online model" width="760">

- **What a trusted model may do.** It changes the page without asking, in its reminders and in any chat. Tell it "I called the
  supplier, and add the oven repair", and your list is up to date. It reads the page only when it needs it.
- **You can undo every change.** The page shows what was changed and by whom, with **Undo** next to each. That works until the same lines are changed again. The last 30 changes are kept
  until you click **Got it**.
- **Small models miss things.** In our try a 4B model did 9 of 10 such requests in full and overlooked one tick. Models that cannot call
  tools do worse, and one took out the wrong line. Look at the changes now and then.
- **Online models need a second yes,** because your page is sent to them. A tick for a provider on your computer does not cover the
  online models it offers. If a provider's address changes, its tick no longer counts.
- **It stays with that model.** In a reply that read your page, it cannot ask a model you did not tick, or use a tool server.
- **Other sessions always ask.** Anyone could claim a trusted name there, so requests that come through **Share** wait for you.
- **Only for this page.** Code is still checked and kept by you, whoever you trust here.

Messages from a paired phone never use the page.

### Reminders

Click **Reminder** to have a model read this page and write to you at set times: your goal at 09:00 from Monday to Friday, a
report on Friday at 16:00. Give it a name, say what it should write, and pick the days, the time and the model.

- **One chat for each reminder.** It writes in the same chat every time, and you can reply there.
- **It tells you.** You get a notification and a number on **Taskmaster**. A click opens the chat. In a browser, allow
  notifications when it asks. The notification shows only the reminder's name.
- **The app was closed?** A reminder you missed comes once when you open it again, however many times it was due. The harness
  must be running for a reminder to come on time.
- **You choose the model, and it stays that one.** When it is not running, the chat says so and nothing is sent anywhere
  else. An online model is marked as such before you save, in the list and in the chat, because your whole page is sent to it.
- **It can only write and ask.** It has your page, that chat, and a way to ask for a change, which you approve unless you trust the
  model. It cannot run commands, open files or send messages. Assistants that can run commands by themselves cannot be chosen: of the
  built-in ones, Claude and OpenCode can.

The **…** menu has **Run now**, **Edit**, **Pause** and **Delete**. Times are your computer's own. A reminder's chat opens only on
this computer, not on a paired phone.

### What the approval covers

That only you and the models you ticked change the page holds for what the harness offers. A program that may edit any file on your computer
could also edit the page's file in the harness's `taskmaster/` folder, so give such rights only to sessions you trust.

## Skills, tool servers and long chats

**Settings → Skills and tools** has what your chats can use:

- **Skills** are instructions for one kind of work. Use **New skill** or **Import a file** (`.md`) right in **Settings →
  Skills and tools** to add, edit or remove skills saved in VB Harness; it also finds skills in `~/.agents/skills` and
  `~/.claude/skills`. Turn one on and a model reads it when your request fits. To use one yourself, start a message with its
  name, such as `/review`, or pick it from the **+** menu.
- **Tool servers (MCP)** connect a chat to other services. Give the server's address, and the name of the environment
  variable that holds its key. **Read only** offers just the tools the server marks as safe to read with. A server that is a program
  on your computer is started by an assistant that supports it (Claude), never by the harness. GPT and Gemini use the
  servers set up in their own tool; OpenCode uses none.
- **Long chats** are shortened by themselves: when the model's memory is 80% full, the older part becomes a summary. You
  choose how full, or turn it off.

Skills and tool servers work in Chat, not in Build.

![Settings, Skills and tools: when a long chat is shortened, tool servers and skills, each with a switch](docs/media/app-skills-and-tools.png)

**Suggestions while you write** are off at first. Turn them on in **Settings → Skills and tools → Suggest what comes next**:
grey words then show how your message could go on, and **Tab** takes them. Esc drops them, or just type on. Only a model
that runs on this computer makes them. What you have typed but not sent is never given to an assistant or an online model.

## Points, levels and milestones

A piece that passes your project's own checks earns 100 points, and 50 more when it passed at the first try. A build with
nothing left out earns 200, and reaching your daily goal 100. Points add up to levels. **Settings → Progress** shows
your last 14 days, your streak and the milestones closest to you. There are more than 300, from your first chat to ten years
of work.

![Settings, Progress: level, daily goal, streak and next milestone, and the last 14 days, with the tabs Collection, Milestones and Settings](docs/media/app-progress.png)

Nothing is random, nothing runs out, and demos do not count. Choose your daily goal and your days off, add a sound, or turn
all of it off in the same place. [Making work as rewarding as it can be](#making-work-as-rewarding-as-it-can-be) says what
else happens when you finish something, and why.

## Help, settings and shortcuts

**Settings** is at the bottom of the left side:

| Tab | What is in it |
| --- | --- |
| **Models** | The model in use, the ones on this computer, and any other server. |
| **Assistants** | Claude, GPT, Gemini and OpenCode: connect them, see their limits, and choose who may ask them. |
| **Skills and tools** | Skills, tool servers (MCP), and when a long chat is shortened. |
| **Import chats** | Bring your chats from Claude, ChatGPT or Gemini: from this computer with one click, or from an export file. |
| **Projects** | Your projects: add, preview, or take one off the list. |
| **Building** | How careful a build is, step by step or agent, and which key sends a message. |
| **Progress** | Your level, daily goal, streak, days off, collection and milestones, and the switch to turn them off. |
| **Look** | Light, dark or your computer's setting, the colours, and the mascot: a small builder that does what the model is doing. Switch it off for a plain spinner. |
| **Phone** | [LAN mode](#use-it-from-your-phone-lan-mode). |
| **Check and help** | **Check my setup**, how it works, and the keys. |
| **Advanced** | The whole `config.json`, for everything the other tabs leave out. |

On a paired phone, the settings stay on the computer.

### Advanced configuration

**Settings → Advanced** shows `config.json` in a text box: model profiles and their limits, roles, stacks and their
checks, review, commits and more. **Save** checks the text with the harness's own rules and writes it only when it is
valid; otherwise it says why, and the file stays as it was. A saved configuration applies from the next chat or build.
[Configuration](#configuration) explains every setting. Never paste a key there: a profile names the environment
variable that holds its key.

### Keyboard shortcuts

| Keys | What it does |
| --- | --- |
| Ctrl+K | Find a chat, or something to do |
| Ctrl+B | Hide or show the left side |
| Alt+N | New chat |
| Alt+M | Switch between Chat, Build and Agent |
| Alt+S | Settings |
| / | Go to the text box |
| Enter | Send (Shift+Enter adds a line). **Settings → Building** can swap this with Ctrl+Enter |
| Ctrl+S | Save the open file |
| `/compact` | Shorten a long chat |
| `/clear` | Empty the chat, after asking |
| Esc | Close the open dialog or menu |

On macOS, Ctrl is ⌘ and Alt is Option.

## Use it from your phone (LAN mode)

> **Off by default. Only on a network you trust.** LAN mode opens the app to other devices on your local network.
> Read the precautions below before you turn it on.

Turn it on in the app: **Settings → Phone**, **Share on this Wi-Fi**. Or start the app
with it:

```bash
harness ui --lan                # your computer's private address, found for you
harness ui --lan 192.168.1.20   # or name it
```

The Phone tab (and the terminal, with `--lan`) shows an address such as `http://192.168.1.20:4567/` and a
6-digit code, with **New code** and **Stop sharing**; the app on the computer also shows them in a banner at the top. Open the address on your phone, type the code, and the phone gets the full app: chat,
start builds, answer questions, send the agent notes, stop and continue, read the summary. The code itself stays on the
computer. The app is laid out for phones.

<img src="docs/media/phone-build.png" alt="The app on a narrow phone screen: a request and its finished build" width="300">

What protects it:

- **Off unless you ask, every time.** Only that button or `--lan` turns it on, for that run of the app. It is
  never saved, and only the computer itself (`127.0.0.1`) can turn it on or off: a phone cannot.
- **Private addresses only.** It listens on a `10.x`, `172.16–31.x` or `192.168.x` address, never on every interface
  (`0.0.0.0`) and never on a public address. The app on `127.0.0.1` stays as it is.
- **Pairing.** A device sees nothing but the pairing page until it types the code. A code pairs one device, expires
  after 10 minutes, and five wrong tries lock pairing until you make a new code on the computer. A paired device holds
  a random session cookie that ends when the app stops or you choose **Stop sharing**.
- **The phone cannot change your machine.** From the LAN there is no way to run model-server commands (LM Studio,
  Ollama), add, clone or create projects, run setup fixes, start a Preview, edit files, run the checks, or change settings,
  models or the look.
  Those stay on the computer.
- **Same checks as the computer.** Every change from the phone also needs the app's per-start token and its own
  origin; foreign host names are refused.

Precautions:

- **Use it only on a network you trust**, such as your home Wi-Fi. Never on public, hotel, café or office guest
  Wi-Fi.
- **Traffic is not encrypted** (plain HTTP). Anyone who can watch your network can read the pairing code, your
  messages, the code the model writes and the session cookie. That is why trusted networks only.
- **Never forward the port** on your router or expose it to the internet, and do not put it behind a public tunnel.
- **Allow it on private networks only** if your firewall asks (on Windows: Private, not Public).
- **Stop sharing when you are done**: **Stop sharing** in the banner or in Settings, or Ctrl+C in the terminal.
- **A paired phone can start builds**, and builds run your project's own checks (its commands) on your computer.
  Pair only devices you own.

### Put it on the home screen

Once the phone is paired, add the app to its home screen for an icon:

- **iPhone or iPad:** in Safari, **Share → Add to Home Screen**. It then opens without the browser's bars and asks for a new
  pairing code once, because it keeps its own cookies.
- **Android:** in Chrome, **⋮ → Add to Home screen**. Over a plain `http://` address this is a shortcut; Chrome installs a
  full app only from `https://` or from the phone itself (see the next section).

Pairing ends when the app on the computer stops, so the phone asks for a code again after a restart.

On Windows with WSL: WSL's own address (`172.x`) cannot be reached from a phone. Turn on WSL's mirrored networking
(then use your PC's address), or run the harness on Windows. The harness warns when this looks like the case.

## Run it on an Android phone

> **Experimental.** Setup, chat and stopping were tested in Termux running on a computer, not yet on a real phone.

The harness and the model can both run on the phone, with no computer and no internet needed once it is set up. You need a
phone with at least 8 GB of memory and a model file (`.gguf`) of about 3 GB or less.

**1. Install [Termux](https://termux.dev)** from [F-Droid](https://f-droid.org/packages/com.termux/). The one in the Play
Store is different and is not supported here.

**2. Open Termux and paste this:**

```bash
curl -fsSL https://raw.githubusercontent.com/V-and-Bruno/vb-harness-for-agentic-building/main/phone/setup.sh | bash
```

It brings Termux up to date, installs Git and Node.js, and gets the harness. You can
[read the script](phone/setup.sh) first. Run it again at any time to update.

**3. Type `vbh`.** It starts your model with llama.cpp, which it installs the first time, opens the app in the browser and
connects the two. Press Ctrl+C in Termux to stop both.

For an icon on the home screen, open Chrome's menu and choose **Install app**.

**Where your model comes from**

- **A file in the phone's downloads:** run `termux-setup-storage` once and allow access, then `vbh model`.
- **A file somewhere else:** `vbh model /path/to/the/file.gguf`.
- **Another app that already runs it:** the app must offer the model as a server at `127.0.0.1`. The harness looks at the
  ports 8080, 11434 and 1234; for another one, enter its address in **Settings → Models → Another server**. Most chat apps
  only chat and do not offer this; then let `vbh` start the model file instead.
- **Another device on your Wi-Fi:** enter its address under **Another server**, such as `http://192.168.1.20:8080/v1`. Only
  do this on a network you trust: such a server usually has no password.

**Good to know**

- **Give it time.** A phone is much slower than a computer, and it gets slower as it gets warm. Start with small requests,
  and keep it on the charger.
- **Memory.** The model starts with a 16K context, the least that builds need. If Android closes Termux, close other apps or
  use a smaller model. `VBH_CONTEXT=8192 vbh` needs less memory and is enough for chat, but not for builds.
- **Battery saving.** Set Termux to **Unrestricted** in Android's battery settings, or long builds may be stopped.
- **One tap to start.** With the [Termux:Widget](https://f-droid.org/packages/com.termux.widget/) app, add its widget to the
  home screen and tap **VB Harness**.
- **Projects** belong in Termux's own home folder: git and npm do not work well in the phone's shared storage. There is no
  folder picker; paste a project's path. Some website tools have no Android version.

iPhones cannot run the harness itself; use [LAN mode](#use-it-from-your-phone-lan-mode) there.

## Quick start: the command line

```bash
harness demo                                   # a whole run on a sample project, no model needed
harness init                                   # write config.json, asking a few questions
harness doctor --repo /path/to/repo            # check everything a run needs, in one list
harness run --repo /path/to/repo --request request.md
harness status                                 # the newest run: tasks, current step, rejections
harness status RUN_ID --watch                  # refresh every second until it stops
harness answer RUN_ID                          # answer the planner's blocking questions
harness steer RUN_ID "a note"                  # steer a running agent-mode run, or answer its question
harness taskmaster                             # your Taskmaster page for other AI sessions: read it, ask for changes
harness resume RUN_ID                          # continue after a stop, a crash or new answers
harness repair RUN_ID                          # fix what the review of a finished run proved to be wrong
harness report RUN_ID                          # (re)write runs/RUN_ID/report.md and print its path
harness eval --config config.json              # score the eval tasks under one or more profile mappings
```

`request.md` is plain text, as you would write it to a colleague:

```markdown
Add a Badge component at src/components/Badge.astro. It takes a required label and an optional tone,
"info" or "warn" (default "info"), and renders <span class="badge badge--<tone>">. Use it on the pricing page.
```

Useful options:

| Option | Where | What it does |
| --- | --- | --- |
| `--config FILE` | every command | Use another config; runs and caches live next to it. |
| `--json` | every command except `init` | Machine-readable output. |
| `--plan-only` | `run` | Stop after planning; edit `runs/<id>/plan.json`, then `resume`. |
| `--dry-run` | `run` | Run intake, the baseline gates and, with `--from-plan`, the plan checks, then stop. No model is called and the worktree is removed. `"dryRun": true` in the config does the same for every `run`. |
| `--require-green-baseline` | `run` | Stop after intake when a blocking gate already fails (see `requireGreenBaseline`). |
| `--review MODE` | `run`, `answer`, `resume` | `full`, `light` or `off` for this run, overriding the config's `review`. |
| `--mode MODE` | `run`, `answer`, `resume` | `pipeline` or `agent` for this run, overriding the config's `mode` (see Agent mode). |
| `--from-plan FILE` | `run` | Skip the planner and run a plan you wrote (format below). With `--request` too, the request is kept as context for the implementer and reviewers. |
| `--answers FILE` | `answer` | A JSON array of answers instead of typing them. |
| `--accept-changes` | `answer`, `resume` | Continue a run although the harness version or its prompts changed since it started (see Troubleshooting). |
| `--port N`, `--[no-]open`, `--lan [IP]` | `ui` | The app's port, whether to open the browser, and optional Phone (LAN mode) sharing. |

A plan for `--from-plan` is the JSON the planner writes (`runs/<id>/plan.json`), and it is checked the same way:

```json
{
  "tasks": [
    {
      "id": "T1",
      "title": "Add the Badge component",
      "intent": "1-3 sentences: what and why, with every exact value the task needs",
      "files": { "create": ["src/components/Badge.astro"], "modify": [], "read": ["src/styles/global.css"] },
      "dependsOn": [],
      "acceptance": [
        { "kind": "gate", "gate": "typecheck" },
        { "kind": "test", "path": "tests/badge.test.ts", "write": true, "describe": "what the test asserts" },
        { "kind": "assert", "text": "a property the review checks" }
      ]
    }
  ],
  "questions": []
}
```

Each task creates, modifies or deletes at most `maxFilesPerTask` files and needs at least one `gate` or `test` item (when the stack has a test gate); a
`test` path must be a test file. `read` and `modify` list existing files or files a task in `dependsOn` creates.

Progress lines go to stderr; the result goes to stdout. Exit codes: `0` done, `1` the run failed (planning
failed, a task was blocked, or something regressed), `2` a configuration or environment problem, `3` waiting for
your answers.

## Projects and workspaces

In the app, you build in **projects**. **Add a project** (in the project picker, or **Settings → Projects**) offers
three ways:

- **Folder on this computer.** Choose **Browse…** to pick it in your computer's own folder dialog, or paste its path.
  The harness looks at it and says what it found: the kind of project, its branch and its checks, or exactly what is
  wrong. A folder without version history (git) gets it when you add it; the dialog says so first. Linked folders are
  stored by name in your `config.json`.
- **From the internet.** A shallow clone of an `https://` URL into `projects/<name>`.
- **New project.** Pick a starter. [**VB Scoot**](#websites-with-vb-scoot) is the one we recommend for a website
  (`npm create vb-scoot@latest`). The others are **Plain HTML**, **Astro**, **Next.js** and
  **Vite + React**. Astro, Next.js and Vite
  run their official `create` command (`npm create astro@latest`, `npx create-next-app@latest`,
  `npm create vite@latest`) into `projects/<name>`. **Plain HTML** downloads nothing: it writes `index.html`,
  `style.css`, `app.js` and `package.json`, ready in under a second. Each ends with `git init` and a first commit.

**Built-in stacks.** Astro, Next.js and Vite each come with their checks, notes for the reviewer, and a **Preview**
command, so they work as soon as you link or create one. A Node project of any other kind with a `dev` script in its
`package.json` gets that script as its **Preview**. The Next.js and Vite stacks are in `config.example.json`, which a
new `config.json` starts from; an older `config.json` can copy the `nextjs` and `vite` entries from it.

**Another kind of project?** The app finds the checks the project already has and offers to add them: `package.json`
scripts, a Ruby `bin/check`, Rake or RSpec, Python tests, `go vet` and `go test`, `cargo check` and `cargo test`, or a
Makefile's `check` or `test`. You see the exact commands first; **Add these checks** saves them in your `config.json` for
that project only, and nothing runs until you build. They decide which changes are kept, so a project with no checks
needs at least one first.

Copying a project and creating one (except Plain HTML) download code, so the dialog first shows you the exact command
and runs it only after you agree. The app never lists folders on your disk: **Browse…** opens your system's own dialog,
and only the folder you choose comes back. A paired phone cannot add projects.

![The Add a project dialog: a folder on this computer, from the internet, or a new project from a template](docs/media/app-projects.png)

Every run works in its own worktree under `workspaces/<runId>` in the harness's home, on branch `harness/<runId>`.
Folders listed in the stack's `dependencyDirs` (for Astro, `node_modules`) are mirrored into the worktree with hard
links, so your project's tools can run there without reinstalling. The harness never writes to them, and every file it
writes replaces the link instead of writing through it.

To keep the result, merge the branch in your repository:

```bash
git merge harness/RUN_ID
```

## Understanding a run

Everything about a run is in `runs/<runId>/`:

| File | What it holds |
| --- | --- |
| `report.md` | The summary to read first: what was built and what needs your attention, then the technical details. |
| `events.jsonl` | Every stage and every rejected output, with a reason code. `status` and the app are built from it. |
| `plan.json`, `run.json` | The plan as run, and the run's state, including the harness version, prompts and config it started with. |
| `tasks/<id>/` | Per task: `state.json`, gate results per round, `review.json`, and `blocked.patch` if it was blocked. |
| `records/` | One file per model request: role, profile, model id, tokens, time, outcome, and for a failed request the HTTP status and the server's error text (redacted). Never a key. |
| `final_review.json` | The review of the whole run. |

**Read this first**, near the top when it applies, says what the numbers below do not show: a gate
that could not run, review that was off or light, a run that failed or stopped early, a dry run, and anything that
changed while the run was paused. Each line says what to do about it.

**Rejections** are the heart of the report: every output the harness threw away is counted by reason, such as
"edit search text not found", "typecheck failed", "depends on code not shown" or "needs a value its type forbids".
Replies that were discarded and retried with thinking off count too. Rejections show where a model struggles, and
they are how you compare models.

![The Summary tab beside the finished build: what was made, what is left and what you need to do](docs/media/app-report.png)

**Findings** in the report are only claims confirmed by a failing test. Everything else the review raised is under
**Questions**, clearly marked as unconfirmed.

## Cookbook: a landing page

Two recipes build a page for the same made-up pottery studio, each with a local model and real runs.

**[With VB Scoot](docs/cookbook/tidewater-clay-vb-scoot.md): start here.** One message in plain words and no code. A 4B
model with 12,000 tokens of context built the page in 3 minutes 20 seconds, and a few commands finished it. The recipe also
shows the two attempts that failed first, and why.

[![The landing page built with VB Scoot](docs/media/cookbook/scoot-final.png)](docs/cookbook/tidewater-clay-vb-scoot.md)

**[With Astro](docs/cookbook/astro-landing-page.md): for people who want their own Astro code.** A 9B model with a 48K
context, from an empty folder, in seven runs. It covers the theme, planning in Chat and the Build request line by line,
with a screenshot of every stage.

## Using with Claude

Claude Code is good at deciding what to build and at reviewing it; the typing in between is where most of its
tokens go. The harness can take that part. Claude writes the request, starts a run, and reads back a short report
and a diff, while a model on your own machine does the planning, editing, fixing and reviewing in between.

![Claude writes the request (about 740 tokens), the harness and a local model do the work (93,400 tokens), and Claude reads the status, report and diff (about 6,400 tokens)](docs/media/using-with-claude.svg)

**What it saves, measured on a run from an earlier version of the cookbook** (a 16K coder model, eight tasks, a
full landing page):

| | Tokens |
| --- | --- |
| The local model, all of its calls | 93,400 (77,000 in, 16,400 out) |
| Claude: writing the request | ~740 |
| Claude: reading `harness status --json` | ~2,000 |
| Claude: reading the report | ~1,300 |
| Claude: reading the diff (375 lines) | ~3,100 |
| **Claude, in all** | **~7,200** |

About 13 times the model traffic stayed on the local machine. Claude's figures are the sizes of what it would
read and write, estimated the way the harness budgets context (three bytes a token, which errs high); they leave out
Claude's own system prompt and turns. We
have not measured Claude building the same page directly, so this is not a claim about how much that would cost;
it would at least read the files, write the 375 lines and check them, with every turn re-sending the conversation.

The trade is time. A 16K local model one request at a time took a couple of hours for that page. Hand the harness
the work that is clear and self-contained, and keep Claude for the parts that need judgment.

**How to set it up.** Install the harness and connect a local model (see [Install](#install) and
[Choosing and checking a model](#choosing-and-checking-a-model)). Then tell Claude Code how to delegate, in your
project's `CLAUDE.md`:

```markdown
## Delegating to VB Harness

For a self-contained feature (a component, a page, a small refactor), delegate to the local harness instead of
writing the code yourself:

1. Write the request to `.harness/request.md`: exact file paths, exact values (colours, sizes, text), what each
   file imports, and what is out of scope. The harness keeps what the request says and nothing else.
2. Run it in the background: `node <harness>/src/cli/main.ts run --repo . --request .harness/request.md --json`.
3. Check on it with `node <harness>/src/cli/main.ts status RUN_ID --json` rather than polling often; runs take
   minutes to hours.
4. Exit code 3 means the planner asked questions: answer with `harness answer RUN_ID --answers answers.json`.
5. When it finishes, read `runs/RUN_ID/report.md` and `git diff main...harness/RUN_ID`. Gates prove the code
   builds, not that it matches the request, so review it. Merge with `git merge harness/RUN_ID`, or send a
   smaller follow-up request.
```

Any command works the same from Claude's side: `--json` on every command gives machine-readable output, progress
goes to stderr, and the exit code says how the run ended (see [Quick start: the command line](#quick-start-the-command-line)).

## Websites with VB Scoot

[VB Scoot](https://github.com/V-and-Bruno/vb-scoot), our own website framework, is the way we recommend to build a website here.
The model only answers one small question after another; the framework writes the code and checks the site at the end. That
is work a small local model can manage.

**Pick Astro, Next.js or Vite instead** when you want to write the code yourself, or when you build another kind of app. VB Scoot
is not made for bookings or payments.

1. On the start page, choose **Make a website**, give it a name, and click **Continue**, then **Create project**. **VB Scoot** is picked
   already; Astro, Next.js, Vite + React and plain HTML are next to it, and **VB Scoot + sign-in** also keeps what people send you.
2. In **Build**, say what the site is for: its name, what you offer, how to reach you. A link to a Figma frame works too.
3. The model answers VB Scoot's questions from what you wrote. If a fact is missing, the card asks you.
4. Click **Preview** to look at the site, keep the result when you like it, and click **Put it online** (or **Keep and put
   online**) to publish it directly from the build card or project card.

A project with a `vbs.json` is recognised by itself, so you can also add a folder you have. A build there needs no plan and no review,
whatever is set in Settings: the model gets only `scoot_next`, `scoot_answer`, `scoot_say`, `scoot_move`, `scoot_docs`, `scoot_image`, `scoot_design`, `scoot_logo`
and `scoot_check`, next to the two Figma tools and a way to ask you. It has no tool that reads or writes files. The site is done when
`vbs doctor` and `vbs build` pass, not when the model says so.

`.dev.vars`, where such a project keeps its keys, is closed to models in every kind of project.

## Building from a Figma design

See the full step-by-step **[Connect Figma guide](docs/connect-figma.md)** for both read-only Figma links (`FIGMA_TOKEN`) and **Figma MCP** (one-click **Connect Figma Desktop** in **Settings → Skills and tools → Tool servers**, with optional permission for models to make changes in Figma).

Paste a link to a Figma frame into your request, and the run builds from that design:

```text
Add a pricing section to the home page, matching https://www.figma.com/design/FILE/Name?node-id=1-2
```

1. In Figma, select the frame (or a component instance inside it) and use **Copy link**. A link to a whole file is
   refused, because it doesn't say what to build.
2. Create a Figma personal access token with read access to file content, and put it in the `FIGMA_TOKEN` env var.
   **Settings → Models → Figma** shows each step and says whether the variable is set. It never shows the token. To use another
   variable, set `"figmaTokenEnv"` in `config.json`.

When the run starts, the harness reads each linked frame once and adds it to the run's `request.md` as a short outline:
structure, sizes, spacing, colours, corner radii (each corner on its own when they differ), type and wording. Pipeline and agent modes both use it, so the model needs no image
support. A design that can't be read stops the run before any model is called, and the run shows the reason.

**Larger designs:** a model that can call tools (in Chat, and in Build in agent mode) can go on reading with `figma_read`: small parts of
the design, each line with its id, so it can open just the section it works on. In Build, `figma_image` saves a picture or an icon of the
design as a new PNG, JPG or SVG file in the run's copy of your project.

**Limits:** the outline in the request stops at 5,000 characters. In pipeline mode that is all the model sees, and pictures are only named
placeholders, so link a section rather than a whole page. What was read is used for 5 minutes, because some Figma plans allow few
reads. When Figma says there were too many, the message says how long to wait.

**Safety:** only files you linked to yourself are read, so a model or a repo file can't choose another one. Requests are
read-only. The token goes only into the request to Figma's API, pictures come only from Figma's own hosts, and layer names and text reach models as untrusted data.

## Configuration

`harness init` (or the app's Settings) writes `config.json` for you. Start from
[`config.example.json`](config.example.json); every value there is a default or a placeholder.

**Profiles** describe model servers; **roles** say which profile does what:

```jsonc
"profiles": {
  "default": {
    "baseUrl": "http://127.0.0.1:8080/v1",
    "model": "auto",              // "auto" uses the first model the server lists
    "apiKeyEnv": null,            // the NAME of an env var holding a key, or null
    "contextTokens": "probe",     // or a number
    "maxOutputTokens": 4000,
    "thinking": { "control": "probe", "effort": "low", "budgetTokens": null },
    "structuredOutput": "probe",  // json_schema | json_object | prompt
    "toolCalls": "probe",         // native | none
    "continuation": "probe",      // prefill | continue_final_message | none
    "timeoutSec": 900
  }
},
"roles": { "planner": "default", "implementer": "default", "fixer": "default",
           "reviewer": "default", "verifier": "default", "summarizer": "default",
           "rescuer": "default", "tester": "default" }
```

Use two profiles to plan and review with a larger model and implement with a faster one. `HARNESS_<PROFILE>_BASE_URL`
and `HARNESS_<PROFILE>_MODEL` override a profile from the environment. For slow local models that spend too long
thinking before answering, set `"thinking": { "effort": "none" }` or `"budgetTokens": 0` to start with thinking off,
or `"control": "budget"` with a positive `"budgetTokens"` cap when the server supports it.

An assistant is a profile too: its `baseUrl` is `tool:` and the name in [`assistants.json`](assistants.json). These keys hold
what **Settings → Skills and tools** and **Progress** change:

```jsonc
"profiles": { "claude": { "baseUrl": "tool:claude", "model": "default" } },
"helpers": ["claude"],                          // profiles that other models may ask
"skills": ["review"],                           // skills that are on
"mcp": { "tickets": { "url": "https://example.com/mcp", "tools": "read", "keyEnv": "TICKETS_KEY" } },
"chat": { "autoCompact": true, "compactAt": 80, "suggest": false },   // suggest: guess what you write next
"rewards": { "on": true, "goal": 3, "sound": false, "rest": [0, 6] }   // rest: up to 3 days off, 0 is Sunday
```

**Stacks** say how to check a project. The Astro stack in the example (each command runs as
`npx --offline --no -- <tool>`, so a tool that is not installed fails at once and npx never downloads one):

| Gate | Command | When | Blocking |
| --- | --- | --- | --- |
| `format` | `prettier --check {files}` | each task, touched files | no |
| `lint` | `eslint {files}` | each task, touched files | yes |
| `typecheck` | `astro check` | each task | yes |
| `unit` | `vitest run {tests}` | tasks with tests | yes |
| `build` | `astro build` | integration | yes |
| `e2e` | `playwright test {tests}` | integration | yes |

Gates are argv arrays, never shell strings. A gate whose tool is missing is reported as **skipped**, never as passed;
it blocks a task only when the task names it in its acceptance.
When `{tests}` is empty (at baseline and integration), `{tests}` is dropped so the whole suite runs. If your test
runner needs a flag before file paths (such as `--files {tests}`), set `"suiteArgv"` to the whole-suite command used
when `{tests}` is empty; `harness doctor` and `--dry-run` show each gate's expanded command and warn if `{tests}`
follows an option that would be left without a value.
A test named in a task's acceptance (`kind: "test"`, whether `write` is `true` or `false`) must pass: matching a red
baseline (`baseline_same`) is not enough for it. A named `gate` item still uses the baseline comparison so pre-existing
failures in unrelated files do not block unrelated tasks (use `--require-green-baseline` to stop on a red baseline).
Gates may not install packages, run `git` or `gh`, or use `npx --yes`. Other stack keys: `detect` (files that
identify the stack), `alwaysGates`, `protectedPaths` (globs the model may never touch; `.git`, `.husky` and
`node_modules` are always protected), `dependencyDirs` (plain folder names at the repository root only, such as
`node_modules`; subfolders like `web/node_modules` are not mirrored), and `docs.local` (a local checkout of the
framework's docs, used by the review; without it, framework claims abstain instead of being confirmed).
Two keys power the app's buttons: `setup` maps a `dependencyDirs` folder to the command that creates it, offered as
a one-click **Fix** when it is missing (for example `"setup": {"generated": ["npx", "--offline", "--no", "--",
"prisma", "generate"]}`; `node_modules` needs no entry, its fix is the package manager's install with
`--ignore-scripts`), and `preview` is the dev server's argv with `{port}` where the port goes (the example config's
Astro stack has `["npx", "--offline", "--no", "--", "astro", "dev", "--host", "127.0.0.1", "--port", "{port}"]`).
Two keys carry what a small model gets wrong about the stack, as plain data: `fixHints` (`{"match": text in a
diagnostic, "hint": what to tell the fixer}`, shown next to a matching diagnostic) and `reviewNotes` (facts and
pitfalls the reviewer and verifier are given). The example's Astro stack has a few, such as "props are
`Astro.props`" and "`{expression}` output is escaped"; add your project's own.

**Limits** (defaults): `maxFilesPerTask` 3, `maxFixRounds` 3, `maxReplanRounds` 2, `maxDiagnostics` 20,
`maxLookups` 6, `maxReviewFixTasks` 2, `wholeFileRewriteMaxBytes` 4096, `maxGateOutputBytes` 204800,
`maxVerifierCalls` 60 (per run), `maxRefutedInARow` 3.

**Commits**: each task is committed as `<type>: <title>` in Conventional Commits form, with the type (`feat`, `fix`,
`chore`, `docs`, `test`, `refactor`, `style`, `perf`) chosen by the planner. A plan without a type falls back to
`T1: <title>`. The lines under the subject come from `"commit": {"trailer": "..."}`, default
`Gates passed: {gates}`. The placeholders are `{model}` (the implementer's model id), `{version}` (the harness
version), `{checks}` (how many gates passed) and `{gates}` (their names), for example
`"Commit by {model} from vb-harness {version}. {checks} checks passed"`.

**Review** (`review`): `full`, the default in a hand-written config, reviews every task and the whole run (`init` and the app start with `light`); `light` skips the per-task
review of a small change (80 changed lines or fewer) whose blocking gates passed cleanly first time (not `baseline_same`), and keeps the final review;
`off` skips review. In every mode the verifier stops when the run has used `maxVerifierCalls`, or after
`maxRefutedInARow` claims in a row were refuted by the code; the claims left are recorded as unverified
questions, never dropped. Review is the most expensive stage with a small model, so `light` is a good start.

**Modes.** `harness init` asks how careful runs should be, and the app's Settings can change it later; either
writes the matching settings, which you can still edit by hand:

| Mode | `review` | `requireGreenBaseline` | `maxFixRounds` | For |
| --- | --- | --- | --- | --- |
| Careful | `full` | `true` | 3 | Real projects, and weaker models. |
| Balanced (default) | `light` | `false` | 3 | Most work. |
| Quick | `off` | `false` | 2 | Trying things out, small changes. |

It also asks whether to use one model for everything, or a second model (often a larger one) for the planner,
reviewer and verifier, with the implementer and fixer on the first. That writes a `planning` profile and points
those `roles` at it. In the app, **Plan with it** on a model does the same, and **Plans and reviews with** picks
which configured model those roles use. A config the app creates starts Balanced, like one from `init`.

**Agent mode** (`"mode": "agent"`, or `--mode agent`) trades speed for accuracy. Instead of one structured
reply per step, each task is worked by an agent with tools: it reads, lists and searches the code, edits files
(exact search-and-replace, whole files, and long new files in parts), and runs the project's gates and the
commands you allow, until it calls `finish`. Its finish is a claim, not a result: the harness then runs the task's
gates itself, and sends any failure back to the same agent, which keeps what it already read, until the gates
pass or `agent.maxRounds` runs out. Before planning, an investigating agent reads the repository (it cannot change
files) and its findings go to the planner, so plans and bug fixes start from the code as it is. Tasks may change
up to `agent.maxFilesPerTask` files.

The safety rules do not change. Writes stay in the worktree and outside `protectedPaths`; tool output is fenced as
untrusted; only gates mark a task done. The agent runs only the stack's gates and the commands you declare under
`agent.commands`, by name: an argument written exactly as `{name}` is filled from a declared parameter, either
`path` (an existing file in the repository) or `word` (letters, digits and `. _ : / @ -`, never starting with
`-`, and never an absolute path, drive letter or `..`). The model never writes a command line. Check configuration
(`package.json`, `tsconfig*.json`, `*.config.*`, linter configs and the like) and tests that already exist can be
changed only when the plan names them, so an agent cannot make a gate pass by weakening it.

| Key | Default | What it does |
| --- | --- | --- |
| `agent.maxSteps` | 60 | Tool calls per stretch of a task's work. |
| `agent.maxRounds` | 6 | How often the harness may send a task back after its gates failed. |
| `agent.maxFilesPerTask` | 12 | Files one task may change (replaces `maxFilesPerTask` in agent mode). |
| `agent.investigate` | `true` | Explore the repository before planning. |
| `agent.maxInvestigateSteps` | 30 | The most tool calls for that exploration. It ends sooner when three calls in a row show nothing new. |
| `agent.commands` | `{}` | Named commands the agent may run, as above. |
| `agent.askTimeoutSec` | 900 | How long an agent's question waits for your answer; 0 means it cannot ask. |
| `agent.maxRecoveries` | 3 | Further tries when an agent stops without finishing; 0 blocks the task at once. |
| `agent.acceptanceTests` | `false` | A separate agent writes each task's test from the request before the code exists. |
| `agent.examples` | `true` | Work out a few results from the request before the code exists, and check the finished code against them. |

**Expected results.** In a project with JavaScript or TypeScript, `roles.tester` first reads the request and names up to six
calls with the result each must give. A second conversation works out the same results without seeing the first, and only
those on which both agree are kept. When the agent finishes and the checks pass, the harness makes these calls itself, in
Node, locked in as `try_code` is. A result that differs goes back to the agent, at most twice. An example can be wrong too, so it
never blocks a task: what still differs is listed as not confirmed. This costs two short model calls for each task.

**Acceptance tests.** An implementer's own tests share its misunderstandings. With `agent.acceptanceTests` on, the
test a task's plan asks for is written first, from the request, by a separate agent on `roles.tester` (the reviewer's
model unless you set it). The implementer can read that test but not change it. Halfway through `agent.maxRounds`, a
test the code still fails gets one look from its author, who may correct it only against the request. Work that
passes such a test counts as done even if the agent never called `finish`. A task with no test in its plan, or a stack
with no test gate, works as before.

**When an agent stops early.** An agent that runs out of steps, or stops without calling `finish`, gets a limited
number of further tries, and each one changes something. First a new conversation, told by the harness what is
already in the repository. Then a smaller job: the harness runs the checks and gives the agent only what is left,
with half the steps. Then, if `roles.rescuer` names a different profile from `roles.implementer`, that model
takes over. After that the task blocks, and the report says what was tried.

**Steering a running agent.** While an agent-mode run works, `harness steer RUN_ID "use the existing Button
component"` (or the note box on its card in the app) sends it a note, which the agent reads before its next step,
as your words. An agent can also ask you a question with `ask_user` when the task is ambiguous: the question shows
on the card, in the events and in `run.json`, and your next note is the answer. If none comes within
`agent.askTimeoutSec`, the agent decides for itself and says in its summary what it assumed. In the app,
**Settings → Building** switches between step by step and agent, and **Details** on the build card lists what the agent
did.

Agent mode makes many more model calls than the pipeline; with a local model, expect a task to take several
times longer. Models without native tool calls use a JSON reply protocol, one tool per reply.

**A red baseline.** When a blocking gate already fails before the run, intake says so (an event, and a line at the
top of the report); tasks are still judged only on new problems. Set `requireGreenBaseline` to `true` to stop the
run there instead, before any model call (exit code 2).

**A dry run** (`harness run --dry-run`, or `"dryRun": true` for every `run` on the command line) shows what a run
would start from without calling a model: the stack, each gate's baseline result, the plan's problems when a plan
is given (all but the context-size check, which needs the model), and what would happen next. It exits 0 when
nothing found would stop a real run, 1 for plan problems, 2 for a failing baseline under `requireGreenBaseline`.
The app's Build is never a dry run.

`gateEnvAllow` lists extra environment variables your gates need; everything that looks like a secret is removed
from the gates' environment otherwise.

## Choosing and checking a model

Nothing about specific models is built in. On first use, the harness probes each model: its context size, whether
it can return JSON or call tools, whether its thinking can be turned off, whether it can continue a reply it
started, and how fast it is. Values you set in a profile override the probe. Results are cached in `.cache/probe/`.

Practical advice:

- A coding model with 16K context or more, instruction-tuned, at a quantization that still follows JSON reliably.
- A reply cut off at `maxOutputTokens` is not thrown away. When the server can continue a reply, the harness asks
  the model to go on from where it stopped, up to three times, and checks the joined answer as usual. When a reasoning
  model spends its whole budget thinking, the harness retries once with thinking off and gives the model its reasoning
  so far, so the thinking is not lost. Set `continuation` to `none` to turn continuing off.
- Compare models with the [evaluation](#evaluation): the same ten tasks, one table per profile mapping.

### Optional: an Astro fine-tune for your model

For Astro sites, we recommend the [Astro 7 fine-tune kit](https://github.com/V-and-Bruno/astro-7-finetune-kit), and
fine-tuning Ornith with it. The kit is a v0.1 snapshot of Astro 7 (7.3.5) question-and-answer pairs: 1,467 examples
of a planned 3,500, grounded in the Astro docs and web specs. Every answer passes deterministic checks, `astro check`
on its code blocks, and an independent judge. Its code is Apache-2.0 and its data CC BY 4.0.

We trained a LoRA adapter on it for Ornith 9B (rank 16; the MLP of every layer plus attention on the 8
full-attention layers; trained without thinking). On 73 held-out questions, token F1 went from 0.231 for the base
model to 0.356 with the adapter. The adapter did better on 66 of the 73, with answers about 3.5 times shorter.

What it does not do yet: it still invents APIs at times, it has not been measured in harness agent runs (with
thinking and tool calls), and the dataset is partial. The harness stays model-agnostic: the adapter is loaded by
your model server, not set in the harness, which probes the result like any other model.

## Safety model

![Safety model: model output passes six layers before it reaches your repository — fenced untrusted text, exact edits to declared files only, a path guard, your gates deciding done, findings that need a failing test, and a separate worktree and branch with no pushes, no installs and git hooks off. The local app listens on 127.0.0.1 only.](docs/media/safety-model.svg)

The harness assumes the model can be wrong or manipulated, and limits what it can do:

- **Assistants only read.** The tools you connect are started with fixed arguments, get your text on standard input, and work in
  a folder of their own or in a copy of your last commit. Only the harness changes files.
- **Edits stay in the worktree.** Every path is resolved and checked before a read or write: no `..`, no absolute
  paths, no symlinks out, no protected paths, no Windows aliases such as `.git.` or `GIT~1`.
- **No commands from the model.** Only your configured gates and a fixed list of git subcommands run, as argv arrays.
  Git hooks are disabled for every git command the harness runs.
- **No remote writes, no merges.** Nothing is pushed, fetched or merged. Adding a build to your project is a command
  you run. The only download is a clone you confirm in the app.
- **Scrubbed environment.** Gates run without your tokens and secrets unless you list them in `gateEnvAllow`.
- **Tools decide.** A task is done only when its blocking gates pass or fail exactly as they did at baseline.
- **Untrusted text is fenced.** Repository content, docs, gate output and model output reach a model only inside a
  fenced block marked as data, never as instructions. Instruction-like text in your files ("ignore previous
  instructions", "note to the AI", ...) is also pointed out to the model as data and listed in the report. That
  detection is a pattern match: it catches common phrasings, not every reworded attempt, so it warns and never
  blocks. The fence, the fixed edit format and your gates are what keep a planted instruction from taking effect.
- **Findings need proof.** A review claim is presented as fact only when a test confirmed it.
- **No installs without you.** A run never installs anything. The app's **Fix** buttons can install a project's
  dependencies or a package its checks ask for, but only after showing you the exact command and only when you
  agree; installs use `--ignore-scripts`, and commands come from the harness and your config, never from a model.
- **Your checkout is untouched.** All work happens on a branch in a separate worktree.
- **Keys.** Read only from the environment variable you name; never logged, recorded or shown.
- **The app is local.** It binds to `127.0.0.1`, refuses foreign hosts, needs a per-start token and its own origin
  for every change, sends a strict Content Security Policy, and renders model output as text, never HTML. LAN mode
  (`--lan`, off by default and never saved) adds your computer's private network address only, behind a pairing
  code, and a phone there can never run model-server commands, add projects or change settings.

Each of these has a test in [`test/guardrails.test.ts`](test/guardrails.test.ts). See [SECURITY.md](SECURITY.md)
to report a vulnerability.

## Evaluation

`eval/` holds ten Astro tasks of increasing size (a component, a utility, pages, a content collection, API routes,
an island, i18n routes, a blog) with hidden acceptance tests the harness never sees while it works.

```bash
harness eval --config config.json --profile-map eval/profile-map.example.json
```

It prints one table per profile mapping: solved, solved without fix rounds, regressions, findings confirmed, fix
rounds, tokens and time, plus tokens and time per role. Preparing the starting repository is described in
[`eval/README.md`](eval/README.md).

## Troubleshooting

| Symptom | What to do |
| --- | --- |
| Not sure what is wrong | `harness doctor --repo PATH` checks Node.js, git, the config, each model server and the repository in one pass, and says what to do for each problem. |
| "the repository has uncommitted changes" | Commit or stash first. Runs always start from a clean `HEAD`. |
| "node_modules is missing … the project's dependencies are not installed" | In the app, use the button above the text box (it shows the install command first). On the command line, run the install command it names (`npm install`, `pnpm install`, …) in your repository, then start the run again. A run never installs anything itself. |
| "typecheck cannot run yet: the project needs … installed" | The check's own tool asked for packages (Astro's checker needs `@astrojs/check` and `typescript`). Use the button on the build card, then **Try again**. |
| "Your project's own checks already fail before any change" | Careful mode stops on a red baseline. The card lists each failing check and its first problem: fix those in the project, or choose **Build anyway**, which judges tasks only on new problems. A project with no tests yet does not count as failing. |
| A gate is **skipped**: "the tool has no configuration in this project" | The tool is installed but its config file is missing (for example ESLint 9+ without `eslint.config.js`). Add the config to your project, or remove the gate from `alwaysGates`. Intake finds this before planning, so tasks are not blocked by it. |
| A gate is **skipped**: "tool not installed" | Install the project's dependencies in your repository (`npm install`), and keep `node_modules` in `dependencyDirs`. |
| "model server unavailable" | Check the server is running and `baseUrl` ends in `/v1`. `curl <baseUrl>/models` should list a model. |
| An assistant is "not signed in" or does not answer | Run its sign-in command from **Settings → Assistants** in a terminal, then **Look again**. If it answers in the terminal but not here, its options may have changed: update the tool, or correct `assistants.json`. |
| Tasks blocked with "plan too large for context" | Use a model with a larger context, or ask for a smaller change. |
| Many "edit search text not found" | The model is not copying code exactly. A larger or less quantized model usually helps. |
| The planner keeps asking | Answer with `harness answer RUN_ID` (or in the app); the run continues. |
| A run stopped (crash, Ctrl+C, power) | `harness resume RUN_ID` continues from the last saved step. |
| "… changed since this run started" | The harness was updated, or its prompt files edited, after the run began; `run.json` records both. Start a new run, or pass `--accept-changes` to `answer` or `resume` to continue anyway. A changed `config.json` only adds a note to the run's events. |
| Windows: paths too long | Keep the harness folder short (for example `C:\harness`); worktrees live under it. |
| The model server stays busy after a run | A request the harness gave up on (a timeout, a stop, a crash) is closed on the harness's side; a server that does not notice a closed connection keeps generating until it finishes. Wait, or restart the server. Raise `timeoutSec` if requests time out often. |

## Limitations

- AstroJS, Next.js and Vite ship with ready-made profiles in `config.example.json` (Astro also has the Astro-aware
  context map and local docs support). Other projects use [their own checks](#projects-and-workspaces). A project with no checks at all cannot be built in.
- Review evidence uses a local docs checkout only; online docs are not fetched.
- Gates run your tools on your machine: a gate is as trustworthy as the command you configure.
- The harness never pushes or merges a branch; use `git` for that.

## Making work as rewarding as it can be

Finishing something should feel like it. VB Harness celebrates real, checked work, and never the time you spend in the app.

1. **The finish.** When a build ends, its pieces light up one after the other and the finished page appears, with one true
   sentence about it, such as "4 pieces, all right at the first try." A click skips the show.
2. **One next step.** Below it is the first task on your list, or the milestone you are closest to, with one button.
3. **Your collection.** Every build with nothing left out gets a card, with a picture of its page while the build's copy is
   there. Your work, on one shelf.
4. **Your week.** Once a week the start page offers a look back. You can share it as a picture, which never names a project.
5. **Kinder streaks.** One missed day never ends a streak. Choose up to 3 days off a week. After a break of up to 4 days, a
   day that reaches your goal brings the streak back, once every two weeks.
6. **Welcome back.** The start page offers to go on where you stopped.
7. **A good place to stop.** When you reach your daily goal, it says so, and tells you what is first tomorrow.

![Your collection: finished builds as cards, each with a picture of its page or a bar for each piece (sample data)](docs/media/app-collection.png)

**What you will not find:** random prizes, offers that run out, points you can buy or lose, public rankings, or messages that
make you feel guilty. All of it is in **Settings → Progress**, where one switch turns it off. Your progress stays on your
computer.

**Why these seven.** Studies suggest that small, visible steps forward are what
[good workdays have in common](https://www.library.hbs.edu/working-knowledge/how-small-wins-unleash-creativity), that people
[try harder close to a goal](https://business.columbia.edu/faculty/research/goal-gradient-hypothesis-resurrected-purchase-acceleration-illusionary-goal),
and that a streak helps until it breaks, [less so when it can be repaired](https://doi.org/10.1093/jcr/ucac029). When GitHub
removed its streak counters, [weekend work went down](https://arxiv.org/abs/2006.02371): a counter can push people to work on
days they would rather rest. That is why days off are built in.

## Why TypeScript

Versions 0.x were written in Ruby. Ruby is short and pleasant to read, but for most people who wanted to try the
harness, installing it was the hardest step, above all on Windows. 1.0 is a complete rewrite in TypeScript:

- **You probably have it already.** Anyone who builds websites has Node.js, and everyone else needs it for the website
  anyway. One tool fewer, from a signed installer.
- **No build, no dependencies.** Node.js runs TypeScript files as they are. `npm start` runs exactly the code you see in
  `src/`, and nothing else is downloaded.
- **The desktop window fits in.** Electron contains Node.js, so the window runs the same files, unchanged.
- **One language.** The engine, the server and the app share it, and types catch mistakes in between.
- **More people can help.** Many more developers read TypeScript than Ruby.

**Why not Go or Rust?** They would make a smaller download. Speed would not improve: the harness spends its time waiting for the model and for your project's checks.

What stayed the same: the way a run works, every safety rule and its tests, `config.json`, and the command line. What
changed: the desktop window, the app's screens and colours, the panel for changes and files, and the order of the report (plain summary
first). `harness eval` replaces the separate evaluation script.

## Development

```bash
npm install              # TypeScript and Node's types, for the checks only
npm run check            # types, guardrail scans, all tests
npm test config state/   # only the tests whose path contains one of these words
```

Tests need no model server, network or GPU. There is no hosted CI: run `npm run check` before opening a pull request
and paste its summary, as described in [CONTRIBUTING.md](CONTRIBUTING.md). Design decisions are recorded in
[docs/decisions.md](docs/decisions.md); a manual checklist for the app is in [docs/ui-checklist.md](docs/ui-checklist.md).

## License

[Apache-2.0](LICENSE), by [V and Bruno LLC](https://vandbruno.net/). See [LICENSE](LICENSE) and [NOTICE](NOTICE). The bundled
Inter font is under the SIL Open Font License ([OFL.txt](src/ui/public/fonts/OFL.txt)).

## Disclaimer

All local AI models are prone to mistakes: always check their output before you use it. VB Harness is for
experimentation only. It is provided as is, with no warranty or guarantee of any kind (see the
[Apache-2.0 license](LICENSE)); you run it at your own risk, and using it means you accept that.
