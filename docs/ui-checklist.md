# App checklist (run by a person)

The automated tests cover the server, the API and the I15 rules. These checks need a browser and a person. Run them
before a release, with a model server running, and note the browser and date.

## Start

- [ ] Double-clicking the start file opens the app in its own window. With Node.js or Git missing, it says what the tool is for and asks
      before installing it.
- [ ] With no `config.json`, the app opens on "Welcome to VB Harness" with one button. One running model connects by itself; with
      several, **Start** takes the first and **Other choices** lists the rest; with none, a model started later is found without a click.
- [ ] LM Studio with the server stopped: **Start** starts it; **Load a downloaded model** loads one; **Free the memory**
      unloads all.
- [ ] Ollama: **Download** with a typed name pulls it.
- [ ] **Another server**: an OpenAI-compatible address lists its models; typing a key instead of a variable name is refused.
- [ ] **Use** on a model: what it can do shows in one line.
- [ ] **Watch a demo** runs without a model and ends with changes to look at.
- [ ] With a model and no project, sending a text in **Build** makes a new project named after it and starts the build.

## Chat

- [ ] A new chat takes its first message as its title. The menu on a chat renames and deletes it, after asking.
- [ ] Enter sends and Shift+Enter adds a line; **Settings → Building** swaps this.
- [ ] **Settings → Import chats**: with sessions on this computer, one click imports them; an export file can be dropped or
      chosen; importing again adds nothing twice; a damaged file says so.
- [ ] A draft survives switching chats and reloading the page.
- [ ] Replies stream; **Stop** ends them. Thoughts fold away and can be opened, also after a reload.
- [ ] Headings, lists, tables and code blocks render; code can be copied.
- [ ] A reply containing `<img src=x onerror=alert(1)>` or `<script>` shows the text literally and runs nothing.
- [ ] A picture, a `.csv`, `.xlsx`, `.pdf`, `.docx`, `.pptx` and a text file can be dropped anywhere on the page, pasted or chosen, and show
      above the text and in the sent message; a text-only model says it cannot see pictures. A drop in **Build** moves to **Chat**.
- [ ] A warning below the box fades away after about 12 seconds.
- [ ] Naming a file ("the plan.docx in my Downloads") shows it with a dashed line. Sending asks in a card above the box: Enter
      attaches it, Escape goes back.
- [ ] **Build this** fills the text box and starts nothing.
- [ ] `/compact` and `/clear` work; `/clear` asks first.

## Build

- [ ] The card says in plain words what is happening and ticks off each piece. **Details** is folded.
- [ ] A question from the planner or the agent is asked in the card, and answering it continues the build. Answers to pick from
      are shown where the planner gave some, and there is always room for your own words.
- [ ] A failed build says why in one sentence and offers **Try again** or **Continue**.
- [ ] Reloading the page during a build shows it without gaps or duplicates. Closing the app mid-build and opening it
      again shows it as stopped, with **Continue**.
- [ ] A project without its dependencies says so above the text box; the fix shows its command and runs only after a yes.
- [ ] **Preview** opens the project's site and can be stopped; the project's own folder has no new files afterwards.

## Changes and files

- [ ] A build whose every piece passed gets the stamp; a click opens the picture, and copying and saving it work.
- [ ] **Review changes** lists every changed file with added and removed lines, new and deleted files included.
- [ ] **Files** opens any text file of the build. An edit is saved with **Save** and Ctrl+S, and shows up in **Changes**.
- [ ] Leaving a file with unsaved edits asks first.
- [ ] After an edit, the panel suggests running the checks again; **Run checks** shows which pass and which fail.
- [ ] **Keep changes** shows the command and copies it. The project's own folder is unchanged until it is run.
- [ ] Protected files (`.git`, `node_modules`) cannot be opened for editing.

## Assistants, skills and tools

- [ ] **Settings → Assistants** says for each tool whether it is installed, signed in and connected. The sign-in command copies.
- [ ] Handing a chat over keeps the whole conversation, both ways, and a line says from whom to whom.
- [ ] A model that asks another shows a row per question, with the answer inside, also after a reload.
- [ ] The bars at the bottom left match what the tool itself reports, and follow after a reply.
- [ ] A tool at its limit gives an error in words, with buttons to hand the chat over.
- [ ] A skill can be turned on, picked from **+** and used by its name. A tool server that is down does not stop a chat.

## Progress

- [ ] Each piece of a build shows its points once it passes, and the finished build adds them up. A demo shows none.
- [ ] A new level and a milestone are announced once. With "reduce motion" on, nothing moves.
- [ ] The end of a build with a page: pieces light up in order, the stamp lands, the page appears, all in view. A click ends the show.
- [ ] The start page: Taskmaster and the achievements are one panel, "Build it" stands on the first task only, and at most one line stands under the title: last week (once a week), "Done for today", or "Welcome back".
- [ ] **Progress** and **Skills and tools** open on the part shown last, and keep it after a change.
- [ ] A build's card in the collection opens its chat. A build without a page shows a bar for each piece.
- [ ] Turned off in **Settings → Progress**, nothing of it is left on the other pages.

## Look

- [ ] Light and dark follow the computer, and a fixed choice sticks after a reload with no flash of the other.
- [ ] A colour set or a picked colour applies at once and is still there after a reload. Hard-to-read text is flagged.
- [ ] Everything works with the keyboard, and the focus ring is visible. With "reduce motion" on, nothing moves.
- [ ] At phone width (375 px) nothing scrolls sideways; the chat list opens over the page; the panel fills the screen.
- [ ] The browser console shows no errors.

## Desktop window

- [ ] A second start brings the open window to the front instead of opening another.
- [ ] Closing the window during a build asks first; closing it otherwise leaves no process behind.
- [ ] Leaving with an unsaved edit asks first. The window opens again where it was.
- [ ] Links to other sites open in the browser. Copy and paste work, also from the right-click menu.
- [ ] A build that finishes while the window is in the background shows a notification.
- [ ] The installer (`npm run dist --prefix desktop`) installs, starts, finishes the demo and uninstalls.

## Phone

- [ ] **Settings → Phone → Share on this Wi-Fi**: the line at the top shows the address and code; a phone pairs with the
      code and can chat, build and read the summary. Changes, files, adding projects, fixes, Preview and Settings are not offered
      there. **Stop sharing** signs it out.
- [ ] The panel beside a chat shows Design, Diagram and Tasks, also before the first build; without a chat, Design and Diagram.
- [ ] Taskmaster: type in a new list, rename it, and stay on it. A chat's Tasks tab shows only its own list, and All shows it too.
- [ ] Design opens on a blank canvas when nothing was designed in the chat, and "Designs in other chats" is always listed.
- [ ] Agent: sending without a folder asks which one. The answer names its files. An online model asks before files are sent.
- [ ] Agent: a command the model wrote shows its purpose, effect and code above the text box; "Don't run it" lets the reply go on without it.
- [ ] Hover hints are the app's own cards everywhere, never the browser's. An assistant's limits open beside the sidebar, with bars.
- [ ] Documentation: the blank book opens and starts to write after one click. Stop keeps the finished pages, and Go on writes the rest.
- [ ] A finished book shows its real site. Another look, a dropped picture, a rewritten page and Save as PDF (its links work) all do what they say.
- [ ] Documentation, first start: VB Harness's own book is there and can be read at once. Save as PDF asks before it downloads anything.
- [ ] Agent, changes: the list shows edits and the bin first. Do it, Not now, Undo and single ticks do what they say, and the folder is as before after Undo.
