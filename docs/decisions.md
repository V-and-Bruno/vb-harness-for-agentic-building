# Decisions

Departures from the spec's SHOULD defaults, and choices the spec leaves open. Newest last.

## M0: repository skeleton

- **Version in its own file.** `Harness::VERSION` lives in `lib/harness/version.rb` (required by `lib/harness.rb`)
  so the gemspec can load it without loading the whole library.
- **Minimal `Harness::Exec` already in M0.** `bin/check` must run `ruby -wc` and the tests as subprocesses, and the
  only allowed way to do that is `Harness::Exec`. M0 ships argv-only running, a scrubbed environment, a timeout
  (process-group kill on POSIX, `taskkill /T /F` on Windows) and an output cap. Windows `PATHEXT`/`.cmd`
  resolution and the full test set for timeouts and caps follow in M1.
- **`[cmd, argv0]` form.** `Exec` calls `Open3.popen3(env, [argv[0], argv[0]], *rest, ...)`. With a plain
  one-element argv, Ruby may hand the string to a shell; the pair form never does.
- **Reader threads, not `IO.select`.** `IO.select` does not work on pipes on Windows, so stdout and stderr are
  drained by one thread each.
- **I1 matches at a word start.** The denylist is matched case-insensitively, but not after a letter or digit.
  Otherwise the provider name "ollama" (section 11.2) would count as a model family.
- **I3 scan scope and method.** The scan covers `lib/`, `exe/` and `bin/`. Comments and simple string literals are
  blanked first, so a chat role named "system" is not a hit. The pipe forms of `open`/`IO.read` are matched on the
  raw line.
- **I13 secret patterns need a body.** `sk-` must not follow a letter or digit and needs 16+ key characters, so
  `task-1` or `disk-usage` do not match; `ghp_`, `github_pat_` and `AKIA` likewise need their key body. The file
  set is what git would commit (`git ls-files --cached --others --exclude-standard`), with a directory walk as a
  fallback when git is missing.
- **Scanners live in `test/support/guard_scan.rb`.** The denylist and shell patterns must not appear in `lib/`.
  Every scanner has a positive self-test, so an empty result means "clean", not "scanner broken".
- **No `stringio` in tests.** It is not on the I14 allowlist, so tests use a small `TestSupport::Sink`.
- **CLI.** `harness --version` and `--help` work; every subcommand reports "not implemented yet" with exit code 2
  until its milestone lands.
- **Spec and agent notes stay outside the repository.** The design spec and the agent working rules live one level
  above this checkout and are not committed.

## M1: config, Exec, model layer

- **Batch files run directly, not through `cmd.exe /d /s /c`.** Checked on Windows: Ruby quotes each argument,
  so a resolved `.cmd` path with spaces (e.g. a Node install under Program Files) breaks under `cmd /s /c`. Passing
  the resolved `.cmd` path straight to `Open3.popen3` lets Ruby wrap it in `cmd.exe` with the right quoting.
  The safety rule stays: arguments to a `.cmd`/`.bat` that contain `& | < > ^ % "`, CR or LF are refused
  (`UnsafeArgumentError`). `Exec.resolve` follows `PATH` and `PATHEXT` and never picks an extensionless shim.
- **A timed-out process reports `exit_code: nil` on every OS.** `taskkill /F` leaves exit status 1 on Windows.
- **Pure-Ruby SHA-256 fallback.** Some Windows application-control policies block `digest.so` (and
  `openssl.so`). `Harness::Sha256` uses `Digest` when it loads, else a FIPS 180-4 implementation checked against
  the standard vectors. Without OpenSSL, `https` endpoints are unavailable on such machines; local `http` works.
- **Probe order.** Thinking control is probed before structured output, tools and throughput, so those requests
  run with thinking off and stay short. The JSON-schema check asks a question whose natural answer is prose,
  so a server that ignores `response_format` is not mistaken for one that enforces it. A thinking control
  counts only when it cuts the answer length by at least 20%.
- **Thinking-off request fields** (one per control, in `Wire::THINKING_OFF`): `chat_template_kwargs.enable_thinking
  = false`, `reasoning_effort = "none"`, `thinking_budget_tokens = 0`. They are generic request parameters; the
  probe decides which one a server honours.
- **The schema goes into the system prompt in `json_object` mode too,** not only in `prompt` mode: `json_object`
  guarantees JSON syntax but not the shape.
- **`Completion` has one extra field, `tool_calls`,** which the review tool loop (M6) needs.
- **Usage is summed over every request a call made** (first try, shrink, retry). Records hold one file per HTTP
  request with its outcome (`ok`, a `model.*` reason, `busy:429`, `shrink:N`, `overflow`, `unavailable`).
- **"At most N" shrinks once to N** whenever N is below the current `max_tokens`, as the spec says; if the
  server still refuses, it is a context overflow.
- **`complete_each` batches** ask for `{"items": [...]}` with exactly one entry per item and split into single
  calls on `ModelOutputError` or `ContextOverflowError`. Each item's `Completion` shares the batch's text and usage.
- **Config is strict:** unknown keys are errors (keys starting with `_` are comments). Env overrides:
  `HARNESS_<PROFILE>_BASE_URL` and `HARNESS_<PROFILE>_MODEL`, with the profile name upper-cased and other
  characters turned into `_`.
- **Token estimate:** 3 bytes per token plus 4 per message, deliberately pessimistic.

## M2: worktree, paths, edits, gates, baseline

- **`.git` is always protected,** whatever `protectedPaths` says. Glob matching adds `File::FNM_SYSCASE`, so on
  Windows `.GIT/config` and `.Env` are caught too, and a pattern ending in `/**` covers every depth below it.
  Path segments containing `:` are refused (drive letters, NTFS alternate data streams).
- **The I2 check runs twice per write:** when an edit is staged and again right before the file is written.
- **Edits apply all or nothing.** If any edit is rejected, nothing is written and every rejection is returned,
  so the caller can give the model one retry for the rejected edits. If a write fails midway, files already
  written are restored. A whole-file rewrite needs the file to be under `wholeFileRewriteMaxBytes` and listed
  in `files.modify`. Replace edits keep the file's own line endings.
- **Reverting a task** runs `git checkout -- .` and `git clean -fd`, then deletes the files the task created by
  name, because `git clean -fd` leaves ignored files alone.
- **`blocked.patch` without staging:** `git diff HEAD` for tracked files plus `git diff --no-index -- /dev/null
  <file>` for each untracked file. The harness never stages until it commits, so a revert stays a plain
  checkout and clean.
- **Git allowlist** (`Repo::Git::ALLOWED`) matches whole command shapes, e.g. `checkout -- .` only and
  `worktree add -b <branch> <dir> HEAD` only, and refuses `--exec`, `--output`, `--upload-pack`,
  `--receive-pack`, `--ext-diff` and `--textconv` anywhere.
- **Gate env adds `COMSPEC`** to the base list (Windows needs it to run `.cmd` files) and sets
  `npm_config_yes=false`. With `CI=1` and no TTY, npx would otherwise install a missing package without asking,
  which I10 forbids. Output saying the tool is missing (`could not determine executable to run`,
  `is not recognized as an internal or external command`, ...) makes the gate `skipped` with that reason.
- **Placeholders:** an empty `{files}` skips the gate ("no files to check"). An empty `{tests}` is dropped so the
  whole suite runs (baseline and integration). A path starting with `-` is passed as `./-name`.
- **The baseline runs every gate that does not need touched files** (scope `project` and `tests`, both phases),
  not only project gates and unit tests, so integration gates have something to be compared with in M3.
- **Baseline comparison:** diagnostics are matched as a multiset by (file, code, message), ignoring line
  numbers. Unparsed output compares by its last 60 lines. Timeouts compare by status. A skipped gate is never
  `ok?` (I6).
- **Parsers in M2:** `tsc` and `astro_check` (both tsc formats), eslint "stylish", and minimal `vitest` and
  `playwright` failure lines. Anything else falls back to the last 60 lines.

## M3: the per-task loop

- **Everything a model wrote is fenced when it goes back to a model,** including the plan's task text and the
  previous reply in an apply retry. The retry is one user message ("your previous reply" fenced, plus the
  fenced rejections), not an assistant turn, so I9 holds without exceptions.
- **The untrusted fence tag is `untrusted-data`** (REVIEWER used `untrusted-pr-data`). Injection patterns
  are ported unchanged.
- **Prompt templates** carry the SPDX header as ERB comments, which render as nothing. The edit rules are
  shared between implement and fix through one partial template.
- **Review is a placeholder until M6:** the loop emits a `skipped` event with subject `review` and moves on.
- **A task's final outcome event uses subject `task`** (done at `task.commit`, blocked at `task.commit`,
  skipped at `task.gather`). The fold uses that subject to set task status, so `skipped` events for other
  things (e.g. review) do not change a task.
- **A gate that is skipped during a task blocks it at once** (`gate.skipped:<gate>`): no fix can install a
  missing tool. A gate named in acceptance but not defined by the stack counts as skipped.
- **When a failing gate has no parsed new diagnostics** (timeout, unparsed output), the fixer gets one
  synthetic diagnostic with the gate's reason, and "the same errors twice" compares those too.
- **A model outage stops the queue:** the current task is blocked with `model.unavailable` and reverted, the
  remaining tasks are skipped, integration does not run, and the exit code is 2, so the run can be resumed
  (M4).
- **Integration runs the `integration` gates and every `tests`-scope gate,** without file arguments (the
  whole suite), and compares them with the baseline. A non-blocking gate never fails the run.
- **Gathering in M3** packs the task text, the full text of `modify` and `create` files (required; otherwise
  `TaskTooLargeError`, recorded as `plan.too_large_for_context`), then `read` files and completed-task
  summaries if they fit. Map signatures and docs come with M5. Protected paths are never read into a prompt.
- **`harness run` needs `--from-plan` until the planner lands (M4).** Runs, logs and the probe cache live next
  to the config file.

## M4: planner, plan checks, questions, resume

- **New reason code `plan.unknown_gate`:** an acceptance item that names a gate the stack does not define. It
  would otherwise block every task as "skipped", so the planner is told at once.
- **Outside-the-repo paths in a plan** report as `plan.protected_path` with the message "is outside the
  repository"; the spec lists no separate code for them.
- **A plan given with `--from-plan`, or edited after `--plan-only`,** goes through the same checks but is not
  replanned. Problems stop the run as `plan_rejected` (exit 1) with the messages printed.
- **After `maxReplanRounds` replans the run stops as `plan_rejected` (exit 1),** with the last plan saved and
  every problem printed, as "stop and show the user" asks.
- **The planner's repository view until M5:** the file list (with sizes, skipping dependency, build and binary
  files) plus the full text of files whose path contains a word from the request, packed into two thirds of
  the planner's budget. The context map replaces this in M5.
- **The request itself is not fenced;** it is the user's instruction. Everything else the planner sees (file
  list, files, its previous plan, check messages, and the question and answer pairs) is fenced.
- **Questions:** only blocking questions pause the run (status `waiting`, exit 3). `harness answer RUN_ID`
  takes one answer per blocking question, from `--answers FILE` (a JSON array) or typed on stdin. The answers
  go back to the planner, which plans again, and may ask again.
- **Resume rules per task state:** `pending`, `gathering`, `implementing` and `applying` revert the task's
  partial work and start over. `applied`, `gating`, `fixing`, `reviewing` and `committing` continue at the
  gates with the saved fix rounds and touched files. A task whose commit is already HEAD is done. `done` and
  `blocked` keep their outcome, except `blocked` by `model.unavailable`, which runs again. A task with no saved
  state starts from a clean worktree.
- **The lock lives at `runs/<runId>/harness.lock`,** not in the worktree, where `git add -A` would commit it.
  One run is one worktree, so this is the same "one run per worktree" rule.
- **Run statuses** in `run.json`: `planning`, `waiting`, `planned`, `plan_rejected`, `running`, `done`, `failed`,
  `stopped`.

## M5: context map and packing

- **Files the map leaves out** are the REVIEWER `skipReason` lists (binaries, lockfiles, build output, generated
  and minified files, lines over 1000 bytes), plus `.git/`, `.cache/`, files over 1 MB and every `protectedPaths`
  match. A protected file is never listed, described or summarised.
- **The map cache** is `.cache/map/<sha256>.json`, keyed by the file's language and content hash, so a rescan
  reads every file but parses only changed ones. Summaries are cached next to it by content hash.
- **Import resolution:** relative specifiers, the `~/` and `@/` aliases (both read as `src/`), a `.js` or `.jsx`
  specifier that names a `.ts` or `.tsx` file, and `index` files. Package imports and `tsconfig` paths beyond
  those two aliases are not resolved.
- **A signature** is the file's path, language and size, its route, `getStaticPaths`, resolved imports, export
  names, content collections, the `Props` type text, and each export line as written. Ruby and Python files
  list their `class`, `module` and `def` lines.
- **Content collections** are found where `defineCollection` is assigned (`const blog = defineCollection(...)`).
  The file holding that call is where the schema lives.
- **Packing is strict:** sections go in priority order, and once one does not fit, it and everything after it
  are omitted, so the lowest priorities are always trimmed first. The one fallback is a `files.read` file that
  does not fit in full: its signature is tried in the same place.
- **Diagnostics and the diff in a fix round are counted before every optional section** and never trimmed. The
  loop already caps diagnostics at `maxDiagnostics`, and a fix round without them is useless.
- **Signatures and summaries cover direct imports and importers** of the task's files (`related`, depth 1),
  nearest first. At most 6 summaries are made per bundle. The planner overview uses depth 2 and at most 8.
- **Summaries come from the summarizer role** and are made only when a bundle has room for them. A model failure,
  or a reply that reads like an instruction (I9), means no summary. Large files are cut to the summarizer's
  context first.
- **Docs passages (priority 5) are not packed yet.** They need the REVIEWER docs retrieval, which comes with
  the review port in M6.
- **A task that does not fit at run time is still blocked** (`plan.too_large_for_context`), not sent back to
  the planner. Plan checks already catch this before the run starts, so the run-time case means the files grew
  during the run.

## M6: review port and the section 8 changes

- **Evidence is the local docs checkout only.** Version detection, the BM25 index, the checkout index and the
  retriever are ported. REVIEWER's online docs, network guard and dataset are not: online retrieval needs https,
  and neither is needed for the gate to stay honest, since missing docs make framework claims abstain, never
  accept. The stack's `docs.local` points at a checkout; `docs.siteUrl` (optional) builds links for the report.
- **Framework claims** are recognised with REVIEWER's Astro markers when the stack's framework is Astro. For other
  frameworks only a verdict of `claim_type: framework-api` naming the framework counts.
- **Fetch tools** (`read_file`, at most 120 lines a call, and `find_symbol`, at most 3 files) go through
  `Repo::Paths` (I2) and come back fenced (I9). Everything they return is added to the code the gate checks quotes
  against. `lookup_docs` is offered only when docs are configured. Unknown tools get an error text.
- **Without native tool calls** the model replies `{"lookup": {"tool", "args"}}` or `{"done": true}`.
- **The verifier's schema** adds `depends_on_unseen`, `unseen` and `requires_type_violation`. An accept with
  `depends_on_unseen` abstains (`verify.unseen_code`). `requires_type_violation` rejects
  (`verify.requires_type_violation`) when every type-checking gate (parser `tsc` or `astro_check`) passed for the
  task; with no such gate it has no effect.
- **The challenge** has the same fetch tools and a required `unseen` field. A non-empty `unseen` abstains
  (`verify.unseen_code`) whatever the rest says; only a concrete concession survives.
- **Confirm by test:** the fixer writes one test, named `harness-confirm-<task>-<claim>` next to the project's
  first test file (with its suffix), or under `tests/` with `.test.ts`. It is run with the stack's task-phase
  `scope: tests` gate and compared with the baseline, then deleted. A regression confirms; a pass is
  `confirm.test_passes`; no test gate, no test, or a test that could not run is `confirm.test_not_writable`.
- **Follow-up fix tasks** are `<task>R<n>`, depend on the reviewed task, modify the claim's file, and accept on
  the confirming test plus the parent's gate items. They run right after their parent, are appended to
  `plan.json` (resume knows them), and get their test from `tasks/<id>/confirm-test.json`. A follow-up's own
  review makes no further tasks.
- **Review results** are saved as `tasks/<id>/review.json` and `final_review.json` (findings, questions,
  abstained, rejected, suspicious, failures) for the report in M7. A model outage during review is recorded and
  the commit goes ahead; the next model call stops the run as before.
- **The final review** runs once over `base..HEAD` after integration, with confirmation by test but no follow-up
  tasks. Diffs for review carry 10 lines of context.
- **Limits not in DESIGN.md:** at most 6 diff chunks of up to 1500 lines and 60% of the reviewer's budget, one
  re-evaluation round, verification batches of 3 that split to single claims on failure, 2 passages per support
  check. Discovery gets docs for at most 4 framework APIs, 700 characters each.
- **Task titles are not in review prompts:** they are planner output, so the subject is just the task id (I9).

### Hardening found in review

- **Git never runs hooks.** Every git command runs with `-c core.hooksPath=<.cache>/no-hooks` (an empty
  directory, checked before each call), and commits also pass `--no-verify`. The allowlist only accepts
  `commit --no-verify -m`. Hooks are repository code (or a model's edit to `.husky/`) that would run outside the
  gate allowlist (I3).
- **`.husky` is always protected**, like `.git`, and is in the example stack's `protectedPaths`.
- **Windows path aliases are refused:** a path segment ending in a dot or a space (`.git.`, `.git `) and one that
  looks like a short name (`GIT~1`) are refused before any read or write.
- **Gates cannot install or touch a remote:** a gate whose program is `git` or `gh`, a package manager with an
  install-like subcommand (`install`, `i`, `add`, `ci`, `update`, `upgrade`, `up`, `dlx`), or `npx`/`pnpx`/`bunx`
  with `--yes` is a config error (I4, I10).

## M7: report, init, status and eval

- **The report is built only from the run's files** (run.json, plan.json, task folders, review records, events,
  model records) and rewritten at the end of every run and by `harness report RUN_ID`. Text that came from a
  model is kept on one line, with table pipes and angle brackets escaped, so it cannot add headings, table cells
  or HTML. Integration results are saved as `integration.json` for it.
- **Questions in the report** are the open and answered blocking questions, the planner's non-blocking questions,
  and every review claim that went to confirmation but was not confirmed. Findings list only confirmed claims (I8).
- **`harness status`** prints the progress view of section 11.5 as text, from the event log only. With no RUN_ID it
  shows the newest run; `--watch` redraws every second until the run finishes, waits for answers, or stops after
  planning. "Final review" is a stage in the strip.
- **`harness init`** asks for the server URL, the name of the env var with an API key (never the key, I12), the
  model (listed from `GET /models`, or typed), the context size (`probe` or a number) and an optional docs checkout.
  It validates the result with `Config.parse` before writing. Not ported from the REVIEWER wizard: GitHub owner
  and repos (runs name their repository), cloning the docs (a download), the dataset, and the loopback-only URL
  rule (any OpenAI-compatible endpoint is allowed). Provider detection arrives with onboarding in M8.
- **`dependencyDirs`** (new stack key; `["node_modules"]` in the example astro stack): git-ignored folders that
  are mirrored from the repository into each worktree at intake, as hard links (copies where links fail). Without
  it no Astro gate can run in a worktree, because Node looks for packages only in parent folders. The user's
  folder is only read, and nothing is installed (I10).
- **Eval tasks** point at a prepared local repository through `repo.ref` (a path or `$VAR`, then a commit or
  `HEAD`). Remote URLs are refused, since cloning is a download the harness does not do. `eval/repos/astro-mini`
  is the template; eval/README.md shows how to prepare it with `npm install`.
- **Scoring:** solved means the hidden tests pass with the stack's task test gate (`scope: tests`), run on just the
  hidden files after the run. "Findings confirmed" is confirmed claims / claims sent to confirmation. Regressions
  are integration gates whose verdict is `regressed`. A run that stops waiting for answers is scored unsolved.
  Worktrees are removed after scoring unless `--keep`.
- **Profile mappings** override `roles` and may add `profiles` on top of the base config; with no map, one mapping
  named `config` uses the config as it is.
- **Not verified yet:** the ten hidden tests have not run against a real Astro install here (no Node packages were
  downloaded). They use the container API and may need small fixes on the first manual eval.

## M8: onboarding and the app

- **Fonts:** InterVariable.woff2, InterVariable-Italic.woff2 and OFL.txt from the official Inter 4.1 release
  (github.com/rsms/inter). Nothing else is bundled; no CDN.
- **Two guardrail tests changed, deliberately:** the I3 scan skips binary files (the fonts), and still scans every
  text file under `lib/`, `app.js` included (which therefore has no backticks). The I4 call-site test lists four
  places that start processes: the git wrapper, the gate runner, the fixed provider subcommands, and the
  first-start browser opener. A new I4 test pins the provider subcommand list.
- **Server:** one thread per connection, one request per connection, headers up to 16 KB and bodies up to 1 MB.
  Refusals: 421 for a foreign Host, 403 for a missing token or foreign Origin, 400 for a POST without a JSON
  body, 405 for other methods. CSP, nosniff, no-referrer, DENY framing and same-origin policies on every
  response; no CORS headers.
- **The token** is 32 random bytes per start, in a meta tag of the page. GET requests need no token: they change
  nothing.
- **Chat mode** streams through `Model::Stream` (server-sent chunks), with reasoning fields and inline `<think>`
  tags split into a Thinking block. Context fitting keeps the newest messages that fit in the probed context
  minus the output reserve, the system prompt and 600 tokens for the summary; older messages are summarised once
  by the chat's own model and the summary is cached in the chat.
- **Build mode** runs the pipeline in a thread of the app process (no subprocess). The run id is chosen before
  intake so the card appears at once. Events stream by SSE from `after=<seq>`; the page drops events it has seen,
  so reconnects never duplicate. Answers are one per line in the text box.
- **The progress view** folds events in the browser the same way `Events.fold` does; reason texts come from
  `Reasons::TEXT` in each event (`reasonText`).
- **Providers:** LM Studio and Ollama are probed in parallel with 2 s timeouts. CLI actions: `lms server start`,
  `ls --json`, `load <key>`, `ps`; `ollama list`, `pull <name>`, `ps`; model names match
  `/\A[\w.:\/@-]{1,200}\z/`. The first provider set up takes every role; later ones are added as profiles.
  `harness init` runs the same detection and offers what it found.
- **Mirrored dependencies are protected (I11).** Every `dependencyDirs` folder is added to the stack's protected
  paths, and `node_modules` is protected in every stack, so no edit, test or tool result can target them. Every
  file the harness writes in a worktree goes through `Repo::AtomicFile` (a temporary file renamed over the
  target), which replaces a hard link instead of writing through it. Remaining risk: a project tool run by a gate
  could rewrite a mirrored file in place; the gates are the user's own commands.

## Shakedown with a real model

A first run with a local model on a real Astro 7 project found three bugs, each fixed with a test:

- **Inspection-only tasks** (empty `files.create` and `files.modify`) are rejected by the plan checks
  (`plan.no_changes`), and the planner prompt says to put the reading into the task that writes.
- **A test the task writes** (`{"kind": "test", "write": true}`) is added to `files.create` when the plan does not
  list it under `files.modify`, so the checks, the file count and the edit rules all see it. The edit rules name
  the exact test path to use.
- **Unparsed gate output** (no parser, only the output tail) is compared with volatile text normalised: ANSI
  colours, ISO dates, clock times, durations, sizes, run ids, worktree and temp paths, and content hashes. Two
  unparsed failures match when their exit status and normalised tails are equal; a changed count such as "3 tests
  failed" still regresses. An `astro build` failing identically at baseline and integration is no longer
  "regressed".
- **The eval template** used `/// <reference types="vitest" />`, which Astro 7's types reject; it now uses
  `vitest/config`, and `astro check` is clean on it. Hidden test 01 passes against a reference solution on
  Astro 7.4.

## App colours

After the first real use, the colours were changed so they complement each other. The dark purples of DESIGN.md
11.4 are replaced by neutral blacks (`--bg #0b0b0d`, `--surface #16161a`, `--border
#2b2b33`), the light purple is much lighter (`--accent-soft #ddcbff`), and corners are 4px (cards, inputs) and 3px
(buttons). The brand purple `--accent #5809e0` stays the one strong colour.

## Checks run locally, not in hosted CI

The repository has no GitHub Actions workflows, and pull requests should not add one. The check is
`ruby bin/check`: syntax and warnings, the guardrail scans and every test. It needs no model server, network or
GPU, and runs in a few minutes on a laptop.

- **Contributors** run `ruby bin/check` before opening a pull request, and paste its last three lines (`syntax`,
  `guardrails`, `tests`) with their OS and Ruby version into the pull request description.
- **Maintainers** run it again locally on the pull request's branch before merging, on Windows and Linux with Ruby
  3.3 and 3.4 where they can, so every change is checked on more than the author's machine.
- **Model-backed checks** (evals, live runs against a model server) stay manual, as before.

This departs from DESIGN.md 16, which describes a CI workflow.

## Projects and workspaces in the app

- **Workspaces:** every run's worktree is `<home>/workspaces/<runId>` (home is the folder of `config.json`), never
  next to or inside the user's repository. `workspaces/` and `projects/` are git-ignored.
- **The project picker** replaces the free-text repository path in Build mode. Projects are folders under
  `<home>/projects/`, plus folders linked once by pasting their path; linked folders are stored by name in
  `config.json` (`"projects": [{"name", "path"}]`). Labels are names; paths are shown short (`projects/<name>`,
  `~/...`, middle cut when long). Under the picker a line shows the short path, git, branch, clean or dirty, and
  the detected stack and version, or a precise error.
- **No folder browser:** the server never lists directories. A pasted path is validated (absolute, a folder, the
  top of a git repository, not part of the harness itself) and described, nothing more.
- **Downloads need confirmation:** "Clone from a git URL" (a shallow https clone into `projects/<name>`) and "New
  Astro project" (`npm create astro@latest <name> -- --template minimal --install --no-git --yes`, then `git init`
  and a first commit) first answer 409 with the exact command; they run only when the page sends
  `"confirm": true` after the user accepted a dialog showing it. The git allowlist gains exactly these two shapes,
  `clone --depth 1 -- <https URL> projects/<name>` and `init -q -b main`, and the I4 tests pin them. The create
  command is a fifth process site, also pinned.
- **Chat mode** is a planning conversation: the system prompt asks the model to understand the goal, discuss
  approaches and trade-offs, sketch small steps, and suggest a request for Build mode; it never claims to change
  files.
- **Layout:** the main column is `minmax(0, 1fr)` and the top bar and composer wrap, so nothing runs past the right
  edge at narrow widths.

## Instruction-like text in task context

Before each implement or fix call, every section of the context bundle (files, signatures, summaries) is scanned
with the same patterns the review uses. A match is recorded as a `task.gather` event with reason
`untrusted.instruction_like` (once per task and source), named to the model in a fenced warning that says it is
data, and listed in the report's "Suspicious text" section together with what the review flagged. It never blocks
a task: a pattern match catches common phrasings, misses reworded ones and can fire on harmless text (a security
doc, a test fixture), so blocking on it would be both unreliable and easy to trip. The protection against planted
instructions remains structural: the nonce fence (I9), edits limited to declared files (I2), and gates deciding
done (I7).

## Discarded replies are rejections

A live run showed a gap: the planner's first reply (thinking on) ran out of output room, the server returned 502,
and the client retried with thinking off. The run succeeded, but its events showed 0 rejections; only the request
records showed the lost reply. Now the client calls `on_discard` for every reply it throws away and retries, and
`Run.observe` turns that into a `rejected` event under the role's stage with the reason code (for example
`model.truncated`), so the report counts it. Records also keep the HTTP status and the server's error text
(redacted with the log's token patterns, first 300 characters), and log lines carry the run id and the task id.

The app's report view renders Markdown tables; before, they showed as raw `|` text.

## Chat retries a reply that only thought

A chat reply can spend its whole output allowance on thinking and end with `finish_reason=length` and no text. The
app showed an empty message. Now, when a reply ends that way and the profile's probe found a thinking control, the
chat sends a `notice` event ("asking again with thinking off") and asks once more with thinking off. A message
saved after a retry is marked `retried`, and the app shows a short note on it. If the second reply is also empty,
the chat sends an `error` that names the output allowance and saves nothing, so an empty message never enters the
history.

## Plan checks: files from dependencies, gates that cannot run

Two plan-check gaps showed up in a live Astro run:

- **Files a dependency creates.** A task that read or modified a file created by an earlier task was refused as
  `plan.missing_path`, so a correct plan ("T1 creates global.css, T2 imports it") could never pass. A task may now
  read or modify any file that a task in its transitive `dependsOn` creates. The planner prompt says so, and the
  refusal names the fix: add the creating task to `dependsOn`.
- **Gates the baseline skipped.** The planner was offered every configured gate, including one the baseline could
  not run (a test runner that was not installed). It chose that gate, the gate was "unavailable" for the task, the
  task blocked, and every dependent task was skipped. The planner prompt now lists only gates the baseline could
  run. `plan.gate_unavailable` refuses a plan that names a skipped gate, or that adds `test` items when every gate
  with scope `tests` was skipped. The refusal names the reason and the gates that can run.

## A crashed run is marked failed

The same live run hit a Ruby error in the fix loop: `astro check` reported one diagnostic with a code and three
without one, and sorting `[file, code, message]` keys compared `nil` with a string. The fix compares the fields as
strings. The crash also showed a second gap: the app's build thread kept the error in memory, but `run.json` stayed
`running` forever, so the build card spun and nothing said why. Now a build thread that raises appends a
`harness.crashed` event with the error text and marks the run `failed` (exit code 1). `harness resume` can continue
it from the last committed task.

## A gate missing at intake does not fail integration

Integration reruns the test gates. If a test runner is not installed, that gate is skipped at intake and again at
integration, and the run used to end `failed` even when every task was done. A gate that was skipped at both points
says nothing about the run's changes, so integration now records it as `skipped` ("could not run at baseline
either"), not as a rejection, and it does not fail the run. The report still lists it in the gates table. A gate
that ran at intake and is skipped at integration still fails the run.

## Implementers see the request; fixers see where a missing file is

The same run's code compiled, but the theme was wrong: the planner shortened the stylesheet task to "the required
CSS custom properties", and the implementer, which saw only the task, invented every colour. Gates prove code
compiles, not that it matches the request. Three changes, none tied to a model:

- **The request goes to the implementer and the fixer.** Fenced as data after the task, with "take exact values,
  names and text from it; build only this task's part". It is reserved in the context budget like the diff, and
  cut at 6,000 characters so a long request cannot crowd out the files.
- **The planner keeps exact values.** Its prompt says to copy colours, sizes, wording and names into the intent of
  the task that needs them, and that a task using names another task defines (CSS variables, a component, a type)
  depends on that task and reads its file.
- **A module that cannot be found comes with the files of that name.** T8 spent three fix rounds guessing
  `../components/Layout.astro` for a file at `src/layouts/Layout.astro`. When a diagnostic reads "Cannot find module
  'x'" (or a bundler's "Could not resolve" / "Failed to resolve import"), the fixer is shown up to five repository
  files with the same base name.

## A role that keeps running out of room stops thinking

In the same runs, a verifier reply with thinking on often ran for about three minutes, used its whole output
allowance on thinking, and then answered in seconds when asked again with thinking off. Run 2 had 17 such replies.
The client now counts, per role, the replies that ran out of room (`model.thinking_exhausted` or
`model.truncated`) while thinking was on. After two, that role asks with thinking off from the start for the rest
of the run, and the log says so once. Other roles keep thinking. The count lives in the client, which is made per
run, so the next run starts with thinking on again.

## A retry sees the file as the accepted edits left it

In the cookbook's layout run, a task sent three edits to one file. The first changed the file, the other two
searched for text the first had already replaced, and both were refused. The retry showed the model the file as
it was before any edit, while its retried edits were applied after the accepted one, so they failed again and
the task was blocked. Now the edit rules say that edits to one file apply in order and must not overlap, and
that a small file can be rewritten whole instead. When a retry is needed, it includes each file with refused edits
as the accepted edits left it (fenced, up to 12,000 characters in all), and says to copy the search text from that.

## A build can be stopped from the app

During a long live run the only way to stop a build was to kill the app, which left `run.json` saying `running`
until a resume. The Stop button now also shows while the open chat's build is running, and sends
`POST /api/runs/:id/stop` (token and same-origin, like every POST). That only sets a flag on the run's thread; the
run checks it at safe points: before each task, before integration and before the final review. It never cuts a
task short, so the task in progress still commits or blocks as usual, and a stop can take as long as that task.
The remaining tasks are recorded as skipped ("stopped by the user"), the run ends `stopped` with exit code 2 (as a
model outage does), and the report is written. `harness resume RUN_ID` runs the skipped tasks, then integration
and the final review; committed tasks keep their outcome. The card shows "Stopping after the current task…" until
then, and "stopped" with the resume command after.

## A gate that cannot run blocks only when the task depends on it

A field report: `lint` was in `alwaysGates`, eslint was not installed, and every task was blocked with "lint could
not run" after zero fix rounds, so the model's real type error was never sent back. Touched-file gates such as lint
and format are not in the baseline (they need the task's files), so the integration rule ("skipped at intake
too") did not cover them. Now a skipped gate does not block when the task does not name it in its acceptance and it
did not run at intake: it is recorded as a `skipped` event ("could not run, not blocking") and the gates that did
run get their fix rounds. A gate the baseline skipped is not run again for each task. A gate the task names, one
that ran at intake, and one the stack does not define still block.

## A planner reply that cannot be used is one more round, and a failed plan says so

A field run died at planning: the first plan was cut off, the client's retry with thinking off returned invalid
JSON, and the run aborted. With `--json`, stdout was empty, and `run.json` was left at `planning`. Now a planner
reply that cannot be used (cut off, not JSON, the wrong shape) counts as a replan round: the next prompt says what
went wrong and asks for a shorter plan. When the rounds run out, the run ends `failed` with the reason in
`run.json`, the CLI prints it (and `--json` prints the result with an `error` field), and the exit code stays 1,
which the README now describes as "the run failed".

## A test item must name a test file

A field plan proved an `.astro` page with `{"kind": "test", "path": "src/pages/admin/index.astro", "write": true}`:
the page itself as its test. The plan check accepted it, and the unit gate then ran the test runner on a page. Now
a test item whose path does not look like a test file (a `.test.`/`.spec.` or `_test`/`_spec` name, or a file under
`tests/`, `test/`, `__tests__/`, `spec/` or `e2e/`) is refused as `plan.not_a_test_file`, and the planner prompt
says to give a test file, never the file under test.

## A task may create again a file it created itself

A field run blocked a task on `edit.create_exists` twice: on a retry, the model created a file the same task had
created in an earlier attempt. Edits now take the files this task has already created (kept in its state, so they
survive a resume) and allow a whole-file create over those. Any other existing file is still refused unless it is
small and listed in `files.modify`, so one task cannot overwrite a file another task created.

## A new file has to fit in one reply

A field task created one 250-line file. The implementer's reply was cut off at `maxOutputTokens`, the retry with
thinking off returned no edits, and the task was blocked as a shape problem (`model.schema_mismatch`) after two
calls. Doubling the allowance did not help. Three changes, none tied to a model:

- The planner prompt says how long a new file may be: half the implementer profile's output allowance (the rest is
  for thinking and the JSON around it) at about 40 bytes a line, so 150 lines at 4,000 tokens. Bigger modules are
  split into several files and tasks.
- When a reply runs out of room and the retry with thinking off fails in another way, the error keeps the
  out-of-room reason and both messages, so the cause is not reported as a shape problem.
- A task that creates files and is blocked that way says what to do: split the file, or raise `maxOutputTokens`.

## Cut-off replies and thinking are counted

A field report's Cost table showed 59 tokens out for two implementer calls that took nearly five minutes: both
replies were cut off, the server sent no usage, and only the tiny answers were counted. Now a reply cut off at the
length limit (`finish_reason=length`, or a server error saying the output was incomplete) counts its whole output
allowance, since that is what the model generated. Thinking is counted separately when the server reports it
(`completion_tokens_details.reasoning_tokens`) or estimated from the reasoning text it returns. Request records
carry `usage.thinking`, and the report's Cost table has an "Of which thinking" column and a note on how the counts
are made.

## Review can be light or off, and the verifier has a budget

In a field run the review cost about four times as much as implementing and fixing combined: on one three-file
task the verifier made 68 calls (222K tokens in, 48 minutes) and found nothing, after six claims in a row were
refuted. Two changes:

- **`review`** in the config: `full` (the default, as before), `light` (skips the per-task review of a change of
  80 changed lines or fewer whose gates passed first time; the final review still runs) or `off`.
- **Caps, in every mode.** `maxVerifierCalls` (60 per run, counted by the client) and `maxRefutedInARow` (3): the
  verifier checks them before each batch of claims and before the support and challenge steps of an accepted
  claim. Claims it stops on are recorded as abstained with the reason, and the report lists them under Questions
  as "Not verified", so none is silently dropped.

## Default gates run npx offline

A field report: with eslint and playwright missing, `npx eslint` and `npx playwright` asked npm to fetch them from
the registry (the prompt was cancelled, so nothing was installed). The default gates in `config.example.json` now
run `npx --offline --no -- <tool>`: an installed tool runs from `node_modules`, and a missing one fails at once
with `ENOTCACHED`, without a download or a network request. The runner reads that error as "tool not installed",
so the gate is skipped. Existing configs keep their own gates; `harness init` writes the new ones.

## Gates that cannot run here, and advisory gates

Two field reports. An application-control policy blocked Astro's native compiler binary, so its gates failed for a
reason the model could not fix; and prettier without its Astro plugin failed with "No parser could be inferred" on
every `.astro` file. The runner now reads output like "An Application Control policy has blocked" and "No parser
could be inferred" as a gate that could not run here (`skipped`, with the reason), not as a failure of the code. As
with a missing tool, it blocks a task only when the task names that gate.

Also, a failing non-blocking gate (`format`, by default) never stopped a task but was counted as a rejected output
on every task. It is now recorded as `skipped` with "advisory, not blocking" and the problems, so it shows in the
events without inflating the rejection rate.

## A red baseline is said up front, and can stop the run

A field run's baseline type check failed (a missing `@types` package), and the run planned and implemented anyway,
so every task's type check output was noisy and nothing said why. Now intake records each blocking gate that fails
or times out before the run: an event (`gate.failed:<gate>`, "fails before the run (N problems)"), `run.json`'s
`baselineFailing`, and a line at the top of the report. Tasks are still judged only on new problems. With
`requireGreenBaseline` (or `harness run --require-green-baseline`) the run stops after intake, before any model
call, with exit code 2 and the gates named.

## A request the harness gives up on

A field report saw the model server at full CPU after a run had ended, with no harness process left, and a dev
server then failed to start. On a timeout the harness's HTTP client already closes its connection (Net::HTTP's block
form), which stops servers that watch for a closed client; this server did not. Cancelling on the server side would
need a server-specific endpoint, which does not belong in `lib/` (I1). So the harness now says what happened: the
timeout error names the timeout and says the server may keep working, a test checks that the stub server sees the
client go away, and the README's troubleshooting table explains the symptom.

## Stray commas in a model's JSON are repaired

A field run blocked a task on `model.invalid_json` at the first attempt. Before giving up on a reply, the client
now tries repairs that cannot change what it means: a comma before a closing `}` or `]`, and a doubled comma, with
text inside strings never touched. A cut-off reply is not completed and a missing quote is not guessed, since
either could turn half an edit into an accepted one; those still fail, and the usual retry with thinking off
follows. A repaired reply still goes through the same schema and parser checks.

## Stack fix hints and review notes are config data

A field run's fixer could not repair `Cannot find name 'props'` in Astro frontmatter (it should be `Astro.props`):
three of six components were blocked after two identical fix rounds, while the same model got it right in the other
three. Its review abstained on "raw interpolation" because it could not confirm that Astro escapes `{expr}`, and
missed a route that crashed on a primitive JSON body. Knowledge like this is about the stack, not the harness, so
it is configuration: a stack's `fixHints` (a text to find in a diagnostic, and the hint shown next to it in the
fix prompt) and `reviewNotes` (facts and common mistakes, added to the reviewer's rules and the verifier's prompt
as notes from the configuration). The example's Astro stack ships four hints and five notes; `lib/` stays
stack- and model-neutral (I1).

## The planner sees the installed packages

A field planner asked a blocking question built on a false claim ("there is no vitest dependency in package.json")
while vitest was installed: it only saw the file list, not what the project depends on. The planner's overview now
includes the `dependencies` and `devDependencies` of the root `package.json` (name, version, and "(dev)"; at most
80), fenced as repository data, with "plan only with these, never an install".

## Syntax errors get a whole-file rewrite; observable behaviour gets a test

Two field findings. An unclosed `{ ... .map(...) }` in an `.astro` page gave "Cannot find name 'post'" and
"Unterminated regular expression literal", and search-and-replace fixes left the same errors. The fix prompt now
says to rewrite a small file whole on syntax errors (an unterminated or unexpected token, an unclosed expression or
tag) rather than guess search text. And two bugs passed type check, build and review: settings fields that never
called `onChange`, so edits never saved, and a route that answered 500 to a malformed body. When tests can run, the
planner is told to add a test item for each behaviour someone can observe (saving, what an API returns for good
and bad input, what a click changes), since type checks and builds cannot see it.

## Task files are written as bytes

On Windows every line of a `blocked.patch` ended in CRLF, and `git apply` warned about trailing whitespace on each
one. The patch itself was LF; Ruby's text-mode `File.write` added the CR. Task files given as text (patches,
excerpts) are now written with `File.binwrite`, so they keep the line ends they have.

## A hand-written plan can come with its request

A field run worked around a failed planner by writing `plan.json` by hand, but `--from-plan` and `--request` were
exclusive, so the run lost the request, which the implementer, fixer and reviewers use for exact values. Both can
now be given: the plan runs as written (and is checked like a planner's), and the request is saved as
`request.md` and shown as context. Giving neither is the only usage error. The README documents the plan format.

## Missing dependencies stop the run at intake

A run on a repository without `npm install` skipped every gate as "tool not installed"; the plan check then refused
each task that needed one, and the cause only showed at the end. Intake now checks that every `dependencyDirs`
folder exists in the user's checkout, before the worktree is made (so a stop leaves no branch behind), and stops
with the install command to run: the configured `packageManager`, or the one the lockfile names, or npm. The harness
still installs nothing itself (I10).

## --help lists only commands that exist

`--help` listed `probe`, `cleanup` and `push`, which are planned (DESIGN.md 11.1) but not built, so a first try
of any of them only printed "not implemented yet". Help now lists the built commands with a line on what each
does; the planned ones are not listed, and still say so when typed.

## init offers modes and a second model

`harness init` copied every setting but the server's from the example, so each new config got `review: "full"`
and one model for every role, and the settings that change a run the most went unnoticed. It now asks for a
mode, Careful, Balanced (the default) or Quick, which writes `review`, `requireGreenBaseline` and `maxFixRounds`,
and an existing config whose values match no mode can keep them. Then it asks for one model or two: with two, a
`planning` profile serves the planner, reviewer and verifier, and the implementer, fixer and summarizer keep
`default`. Picking the first model again counts as one model.

## The app's Settings change the mode and the planning model

The modes and the second model were only in `harness init`, so someone who set up from the app got `review:
"full"` and one model for every role, with no way to change either without editing `config.json`. The presets
moved to `Harness::Modes`, which `init` and the app share. Settings now opens with **How runs work**: the three
modes, and a picker for the profile the planner, reviewer and verifier use (the implementer's own, or any other
configured one). **Plan & review** on a model writes it as the `planning` profile, so a second model can sit on
the same server as the first. A config the app creates starts Balanced, as one from `init` does.

## Intake reports every problem at once

Intake stopped at the first problem it found: uncommitted changes, then, once those were committed, missing
dependencies, then a repository no stack matches. Each cost a restart. It now checks all three in the user's
checkout before the worktree exists and reports them together, one per line. A single problem keeps its own error
and message, so a dirty tree alone is still a git error with the same text.

## dryRun does what it says

`dryRun` was accepted and validated in the config but read nowhere, so setting it changed nothing. `harness run
--dry-run` (or `"dryRun": true`) now runs intake, the baseline gates and, with a plan, the plan checks, then
stops before any model call: no probe, no planner. The context-size check is skipped because it needs the
model's limits. The worktree is removed afterwards (the branch stays, like every run's, since the git allowlist
has no branch deletion), the run ends `dry_run`, and `resume` refuses it. The app's Build ignores the key, so a
config shared with the app cannot silently turn every build into a dry run.

## Runs record what produced them

A field run crashed after its prompt files were edited mid-run, and `resume` had no way to notice. Intake now
writes an `identity` to `run.json`: the harness version, a digest of every prompt file, and a digest of the
effective config without the command-line overrides (`--review`, `--require-green-baseline`). `answer` and
`resume` compare it with the current one. A different harness version or different prompts stop the run with
both values named, unless `--accept-changes` is given; the rest of the run would otherwise run on different code
or instructions than its first part. A changed config only adds an event, because raising `timeoutSec` and
resuming is the documented fix for timeouts. After a check the identity is updated, so the next resume compares
against what ran last; runs from before this change get one on their first resume.

## The report says first what its numbers do not show

A report with every task done reads as a clean run even when the lint gate never ran for a missing tool, review
was off, or the config changed while the run was paused. Those facts were in `baseline.json`, the config and the
events, but not in the report. A **Read this first** section now opens the report when any applies: a gate that
could not run, review `off` or `light`, a failed or stopped run (with the resume command), a dry run, and each
identity change accepted on resume. Each line says what to do. The review mode is recorded in `run.json` at the
start and on each resume, since the report is built from the run's files only.

## harness doctor and Check setup

The reasons a run would not start were found one at a time: no config, then a server that did not answer, then a
dirty tree, then missing dependencies, each at a different stage. `harness doctor [--repo PATH]` and **Check
setup** in Settings now look for all of them in one pass: Ruby and git; the config; for each profile a role uses,
that its key's variable is set, its server answers and lists the model; and with a repository, the same checks
intake runs plus whether each gate's tool is there (for `npx -- tool`, in `node_modules/.bin`). Each problem
says what to do; the exit code is 0 when ready and 2 otherwise. Doctor writes, installs and starts nothing, and
asks a server only for its model list, so it costs no tokens; whether the model's output is usable is still only
learned by a run. It replaces the planned `probe` command. A non-blocking gate without its tool is reported but
is not counted as a problem.

## harness demo and Try the demo

Nothing worked until a model was connected, so a first look at the harness needed a model server, a model and a
project. `harness demo` and **Try the demo** in Settings now run the real pipeline on a bundled project with a
scripted model: a small OpenAI-compatible server on 127.0.0.1 that answers each step as a good model would (a
plan of two tasks, a first edit that fails the project's check, the fix, a review that finds nothing) and answers
the capability probe with plain text. The project's check is a Ruby script, so no Node is needed. Everything
lives in `demo/` next to the config: its own config, runs and project, so the user's config and runs are never
touched, and the demo's commits carry their own author, so it works before git knows who the user is. The run is
marked as a demo and its report says so first. In the app the demo is a build card in a chat like any other.

## Agent mode: an agent inside the pipeline, not a second harness

The pipeline asks for one structured reply per step, which keeps weak local models on rails but cannot
investigate a bug, follow a change through many files, or check its own work before handing it in. Agent mode
puts a tool-using agent where that reply was, and keeps everything around it: intake, the worktree, the baseline,
the gates, review, commits, resume, events and the report. A separate agentic harness would have had to rebuild
all of that, and its safety, a second time.

An investigating agent, which can read and run checks but not write, explores the repository before planning;
its findings reach the planner fenced, as model output. Each task is then worked by an agent with tools to read,
list, search, find symbols, edit (exact replace, whole files, and long new files in parts through `append_file`),
view its diff, run the stack's gates and run commands declared in config. The agent's `finish` is a claim: the
harness runs the task's gates itself (I7) and sends a failure back into the same conversation, so the agent keeps
what it read, for up to `agent.maxRounds` rounds. Review and its follow-up fix tasks work as before. An agent that
runs out of steps without finishing goes to the recovery ladder and then blocks its task; unfinished work is never
offered to the gates as done.

The invariants hold by construction. Every write goes through `Task::Edits`, so I2 and `protectedPaths` apply.
Commands are declared in config with fixed argv; the model picks one by name and fills declared parameters, each
checked by kind (a path must exist in the worktree; a word allows no shell characters and cannot start with `-`),
so no model ever writes a command line (I3). Commands run through `Gates::Runner`, one of the places allowed to
start processes (I4), with the scrubbed environment (I5). Every tool result is fenced (I9). Models without native
tool calls use a JSON protocol, one tool per reply, and are never offered tools. Older tool results are cut to one
line when the conversation outgrows half the context, so long tasks still fit.

## What an agent may not touch

A review before merging agent mode found four ways its reach could be misused, all closed before it landed. A
`word` parameter could name a file outside the worktree (`/etc/passwd`, `C:/...`, `..`) as a command argument:
words may no longer start with `/` or `~`, name a drive, or contain `..`. An agent could make a failing gate pass by
editing what the gate checks against (`tsconfig.json`, a test runner's config, `package.json`) or an existing test:
outside the files the plan names, those writes are refused, so the gates keep judging the code rather than being
adjusted to it (I7). `read_file` refuses files over 2 MB instead of loading them, and `list_dir` no longer shows the
names of protected files.

## Steering an agent while it works

An agent works for many steps, and a pipeline-style "answer the planner, then wait" cannot steer that. Notes go
to `runs/<id>/notes.jsonl`, written by `harness steer` (from another terminal) or the app's note box, and the
session adds new ones to the agent's next prompt as the user's words: they are the user's, so they are not fenced
as untrusted. Which notes the agent has seen is kept in `run.json` (`notesRead`), so each reaches it once, across
tasks and after a resume. With `ask_user` the agent can ask one question when the task is ambiguous; the run keeps
going in place (no new run status, so resume and answer are unchanged), shows the question in `run.json`
(`agentQuestion`), the events and the app, and takes the next note as the answer. Without one within
`agent.askTimeoutSec`, the agent is told to decide and say what it assumed, so an unattended run never hangs. The
app also gets a Pipeline / Agent switch in Settings and lists each agent's steps in a card's details.

## A tool without its configuration could not run

The first agent-mode eval on a local model was invalid: the eval project has ESLint but no `eslint.config.*`, ESLint
9+ stops with an error on any file, and the harness counted that as "lint failed". Every task was sent back to fix
a problem no code change could fix, and one that had already fixed its real type error was blocked anyway. Two
changes. The runner now reads "couldn't find an eslint.config" and similar as "the tool has no configuration in
this project", a gate that could not run (I6), not one that failed. And gates that check touched files, which
never ran at baseline, get one trial run at intake on one existing source file: one that could not run is
recorded in the baseline like any skipped gate, so the planner is told, the plan check refuses it, and a task
that does not name it is not blocked by it. A trial that passes or finds problems is not recorded. A gate configured
to change files (a formatter with `--write`) would edit the trial's file, so intake undoes any change the trials
made before a task starts.

## A fix reply that cannot be used costs its round, not the task

An eval rerun on a local model failed five of ten tasks, and the logs showed two of those ending for reasons that
had nothing to do with the code being wrong. A task with fix rounds left was blocked by one reply that ran out of
room, and another by one edit whose search text matched nothing. An unusable fix reply now uses up its round: nothing
was written, the gates give the same result, and the next round is told why the last one failed. The round limit
still ends the task. An implement reply that cannot be used still blocks, because there is no failing check to
fix yet. A third task was lost to the apply retry: the model resent a file that had not been refused, so the file was
created twice in one apply. The resent copy now replaces the kept one.

The same eval had two tasks that passed every gate and failed acceptance, because the planner dropped a requirement
it judged to be a default. The planner is now told to keep every requirement as the request states it. The Astro
stack also gained fix hints for the repeated mistakes: the `glob` loader's name, `astro:content` outside Astro's
build, and Node imports in a project without Node types. These are stack data, not prompts (I1).

## A tool call the server cannot parse is a bad reply, not an outage

An eval run stopped on a healthy server. A reply hit the output limit inside a tool call, the server could not parse
the cut-off arguments and answered HTTP 500, and the client treats an HTTP error it does not recognise as the server
being down, which ends the run. That message now counts as unusable output, like the other server messages about a
reply: the model is asked once more, and if that fails the task is blocked for that reason, while the run goes on.
Any other HTTP 500 still means the server is unavailable.

## A Figma design is read once, from links in the request

Requests can link to a Figma frame. The harness could have given the agent a tool for this, but it reads each link
once at the start of a run and adds an outline to the request instead. Every step of both modes already sees the
request, so pipeline mode gets the design too, and a model that handles tools badly loses nothing. A design that
cannot be read stops the run before any model is called, because building without it would be guessing.

Only links in the user's own request are read. A tool that took a URL from a model would let repo content steer it
to any file the token can see. The outline carries its own fence, because the planner sees a request as the user's
words and a layer name is not (I9). The token comes from a named env var and goes only into the request header (I12).

## An agent may fix a test it wrote itself

An agent cannot change tests that existed before its task, or it could make a failing check pass without fixing
anything. The rule asked only whether the file existed, so a test the agent had just written was refused as well. Two
eval tasks hit this six times each, wrote new copies of the same test instead, and ran out of steps. A test written in
the current task now stays editable for that task. To the next task it is an existing test like any other.

## The harness adds a dependency the planner left out

A plan that reads a file another task creates has to depend on that task. Two eval tasks were lost before any code
was written: told exactly what to add, the model sent the same plan back until the replan rounds ran out. There is
only one possible fix, so the planner's plans are now linked in code before they are checked. Only a file exactly one
other task creates is linked, and never when that would make a cycle; those still go to the checks. A hand-written
plan is not changed, because it should run as written.

## An agent that stops early gets a few different tries

Four eval tasks ended with the agent out of steps or stopped without calling `finish`, often with most of the work
on disk. The task used to block at once. Sending the same conversation back would mostly fail the same way, so every
try changes something: a new conversation, then a smaller job built from the checks' current result, then a stronger
model if `roles.rescuer` names one. The harness writes the summary of the earlier attempt from its own records, because
a model that has just stalled is a poor witness to its own progress. The ladder is short on purpose: some tasks are
beyond the model, and a clear stop is better than hours of retries.

## Acceptance tests are written apart from the implementer

An eval task passed every check with the wrong class name, because the model wrote the code and the test from the same
misreading. With `agent.acceptanceTests` on, a separate conversation on the `tester` role writes the task's test from
the request before the code exists, and the implementer cannot change it. A test written first can be wrong too, and
then a correct task would fail with no way out, so its author gets one look once the rounds are half used, and may
correct it only against the request. Writing the test can fail without costing the task: the implementer then writes
it, as before. Such a test is also better evidence than a `finish` call, so work that passes it counts as done even
if the agent never called `finish`. Without one, unfinished work is still never offered to the gates as done. This
is off by default until the eval has measured it.

## Stack facts stop agents probing for an API

In the eval, agents tried to read `node_modules` 17 times and wrote throwaway tests to find out what Astro
exports, then ran out of steps. Facts about a stack are config data, so the example config's Astro stack now states
the content collection, API route, dynamic page and component test APIs, and says that `node_modules` cannot be read.
Calls to `run_command` also failed 30 times on a shell command or missing parameters, so its errors now show
the commands with their parameters.

## Check the work against the request

In the 0.1.42 rerun, all four failed tasks reported done with an empty final review. No stage compared the result
with the request: discovery sees only the diff, and plan checks see only what the plan lists. One plan dropped a
page its request named. One route left out `prerender`. One class held the literal text `{tone}`.

Two checks now do that comparison. A plan check refuses a plan when the request names a file that does not exist and
no task creates it. A review step goes through the request item by item, for each task and for the whole run. A gap
skips the verifier and goes to the confirming test, because a failing test is its proof (I8) and code that isn't
there has no line to verify. A confirmed gap in a task becomes a fix task. In the final review it is only a finding,
because no tasks run after that point.

The same rerun found a bug in the eval: task 03's hidden test required `<article` and refused `<a`, which `<article`
contains, so no correct solution could pass. It now refuses only a real `<a>` tag. Scores for 03 before this change
are not comparable.

## A calmer app, colours of your own

The app's first look followed DESIGN.md 11.4 closely: solid brand purple for buttons, the user's messages and the
active chat, on near-black, with pure white text and 3-4px corners. In use it read as harsh, and some of its words
did not help a newcomer: a build card was titled by its run id, progress was a text strip of stage codes, a
successful run said "7 rejected", answers to the planner went into the main text box "one per line", and a stopped
run said to type `harness resume` in a terminal.

The app now departs from 11.4, on purpose:

- **Colour carries meaning, not slabs.** A soft charcoal with a violet hint, a muted lavender accent used for the
  one primary action and the active state, and gentle green, amber and rose for done, needs-you and problem. Body
  text is 14.7:1 against the background (it was 18.8:1); every text colour pair still meets WCAG AA. Cards and
  inputs have 10-16px corners.
- **Seven colours define a look.** Every other shade is mixed from them in CSS (`color-mix`), so a custom look stays
  consistent. Settings → Appearance chooses System, Dark or Light and each look's seven colours, with presets and a
  live contrast check. The choice is `appearance.json` next to `config.json` (git-ignored), served as `/theme.css`
  built from validated `#rrggbb` values only, so `style-src 'self'` holds and nothing typed becomes CSS syntax. The
  mode is filled into the page on the server, so it opens without a flash. Only colours change: Inter, the sizes and
  the layout stay fixed.
- **Words for people.** The card's title is the request; a progress bar shows Plan, Tasks, Final checks, Review and
  Report; a **Now** line says in plain words what is happening and how long ago it last moved (a local model can
  be quiet for minutes while it writes a long answer); thrown-away output is "caught by the harness's checks", with
  the reasons under **Why?**. Questions are answered in the card, one field each. Stopped and failed runs have
  **Resume** (`POST /api/runs/:id/resume`, the same `Pipeline#resume` as the CLI). Rename and delete use the app's
  own dialogs instead of `window.prompt` and `window.confirm`; Add project is a dialog that shows the exact command
  before it runs anything, as before.
- **A start page** with three steps (connect a model, add a project, describe what to build) and the demo, instead
  of opening Settings with the text box still active below it.
- **The sidebar shows each chat's latest build** (Building, Needs you, Failed, Stopped, done), from a `run` and
  `runStatus` the chat list now carries.
- **Phones.** Below 760px the sidebar slides in behind a menu button, the card stacks, and inputs use 16px text so
  mobile browsers do not zoom.

Fixed on the way: the top bar kept saying "building" after a run finished (the collapsed card returned before the
status was reset), and a re-render of a running card cleared a half-typed note to the agent; inputs in a card are
now the same elements across renders and keep their focus.

## Getting a first build through: setup fixes, plain failures, Preview, LAN mode

A field run on a fresh Astro project failed four times with nothing a newcomer could act on. Three attempts died at
intake before `run.json` existed, so the app never kept the reason. The fourth said "the baseline already fails:
typecheck, unit, e2e (requireGreenBaseline)". None of the three was broken code: Astro's checker needed
`@astrojs/check` and `typescript`, and vitest and playwright exit 1 on a project with no tests yet.

- **No tests yet is not a failure.** "No test files found" / "No tests found" make the gate skipped with that reason
  (I6 still holds: skipped never counts as passed).
- **A tool that asks for packages** ("requires the following dependency to be installed") makes the gate skipped with
  the package names, and intake stops with a plain message instead of planning around a check that cannot run.
- **One-click fixes** (`ProjectSetup`): missing `node_modules` gets the package manager's install, a missing folder
  with a stack `setup` entry gets that command, and packages a check asked for get a dev-dependency install. The
  app shows the exact command and runs it only after the user confirms, in the project folder, with the gates'
  scrubbed environment and `--ignore-scripts` (I3, I10: the confirmation is the approval). Commands come from code
  and config, never from a model or a request; package names are checked.
- **Failures keep their reason.** `Pipeline#start` writes `run.json` for any intake failure, the card receives
  `error`, and a red baseline is explained gate by gate with its first problem. A failed intake offers **Build
  again**; a red baseline also offers **Build anyway (Balanced)**.
- **Preview.** A stack may name its dev server (`preview`, with `{port}`). The app runs it through `Exec.start` (an
  argv array, the same checks as `Exec.run`) on a free port on 127.0.0.1, for the project or a build's worktree, at
  most three at once, all stopped with the app.
- **LAN mode relaxes I15, with the owner's approval.** `harness ui --lan` adds a listener on a private IPv4 address
  (never 0.0.0.0, a public or a loopback address), for that run only. A device must pair with a 6-digit code (one
  device per code, 10 minutes, locked after five wrong tries) and then carries a session cookie and the token; it
  may chat and run builds but not run provider commands, add projects, run fixes, start previews or change settings.
  Traffic is plain HTTP, so the README says trusted networks only. The loopback listener and its checks are
  unchanged, and the I15 tests stand; LAN tests were added.

## Showing the model's thinking in Chat

A thinking model's reasoning used to sit in a small collapsed "Thinking" pill, with no sign that it was working or for
how long. Chat now shows it the way local chat apps do: while the model thinks, a "Thinking… 4s" header counts up
with the latest line of thought under it, and the panel can be opened to watch it stream. Once the answer starts it
folds into "Thought for 12s", and opening it shows the whole thought process, so a reader can judge how the model
got there. The panel scrolls on its own and follows new text unless the reader has scrolled up in it.

The time runs from the first thinking piece to the first answer piece, measured on the server, and is saved with the
reply (`thinkingMs`), so an old reply still says how long it thought. Inline `<think>` text that arrives after the
answer has started does not stretch it. Reasoning still comes from either `reasoning_content` or inline `<think>`
tags (Model::Stream), so any model that thinks gets the same view.

## Deleting files, and tasks that change nothing

A field run (request 11b) asked a task to delete `tests/CommunityFeed.astro`. The agent had no tool for it, ended with
an empty diff, and the task was committed as done with no changes. Two gaps, two fixes.

- **A `files.delete` list in the plan.** Deleting is a separate intent from changing, so the plan says it: a task
  lists files to remove under `files.delete`. The plan checks treat it like `modify` (the file must exist or come
  from a task it depends on, no protected or outside paths) and count it toward `maxFilesPerTask`; a task that only
  deletes counts as changing something. The key is optional and saved only when non-empty, so older plans read and
  write as before. A file under `modify` may also be deleted, since a planner may not use the new list.
- **Pipeline mode** already had a `delete` edit. `Task::Edits.apply` takes the delete list too: a file listed only
  there may be deleted and nothing else, and every other rule (declared files, I2, `protectedPaths`) is unchanged.
- **Agent mode gets `delete_file`.** It is stricter than the write tools, which may touch files outside the plan:
  it deletes only a file the task lists under `modify` or `delete`, or one the agent created in this task. Then the
  same refusals as writes apply (check configuration and existing tests the plan does not name, the file cap), and
  the delete itself goes through `Task::Edits`, so the path guard runs right before the file is removed. Nothing
  outside the worktree can be named.
- **An empty diff is not done.** Plan checks already refuse a task that declares no files (`plan.no_changes`), and
  follow-up fix tasks always modify a file, so every task that reaches the loop was meant to change something.
  Passing gates prove nothing here: they passed before the task too, and a model's word never marks a task done
  (I7). So when the checks pass with nothing changed, the task gets one more round that says so ("the task made no
  changes"): a fix round in pipeline mode, a message to the same agent in agent mode. Still nothing, or no round
  left, and the task is blocked with `task.no_changes`, which the app shows as "the task made no changes" and the
  plain report as "it made no changes".
- **No legitimate empty task was kept.** The only one considered is a requirement that is already true, which the
  planner is told to keep. Committing it as done would hide exactly the failure above, so it now ends blocked with a
  plain reason, and its dependants are skipped. A resumed task whose commit already landed is still done (that path
  checks HEAD, not the diff). The commit step keeps its "no changes" guard as a defence, though it is now unreachable.
- **The request check no longer skips quietly on an empty diff.** "The diff is in 0 parts" was logged as a plain
  skip. Now an empty change, or one whose every file was filtered out of review, records the check as not run, with
  `request.nothing_to_check` and a line in the review's failures.

## An agent may not write the files of a task still to come (0.1.73)

In a cookbook run, one agent wrote the files of three later tasks. Those tasks had nothing left to change, were blocked
with `task.no_changes`, and a run whose work was all there ended failed. It happened again in the next run.

- **The overreach is refused, not cleaned up.** The run gives each agent task the files that tasks still to come are
  planned to write or delete. Writing, editing or deleting one returns an error naming its task. A file both tasks
  plan stays writable, and so does a file no task plans (a helper).
- **"Already done" was considered and left out.** Marking a task done because its files changed earlier in the run
  would pass a task that did nothing whenever an earlier task shares a file with it, which is common. That is the
  failure `task.no_changes` exists to catch (see "An empty diff is not done").
- **The card says what is unfinished.** A run that raised no error said "The run stopped on an error."

## Projects that are not Astro: their own checks, added once the user has seen them (0.1.74)

The config ships one stack, so a user who pointed the harness at its own Ruby source got "no configured stack matches
(stacks: astro)" and nothing to click.

- **Suggest, do not assume.** `Gates::Suggest` reads a few well-known files and proposes fixed argv. It runs, installs
  and writes nothing. The gates become real only as a stack in `config.json`, written after the user saw the exact
  commands, so I3 ("commands from config") still describes everything a run executes. LAN devices cannot do it (I15).
- **Per project.** Two Node projects have different scripts, and a stack's detect files cannot tell them apart. A
  stack may name one folder (`project`); it is then used for that project only. A run works in a copy, so the stack is
  looked up by the project's own folder.
- **No checks, no build.** With nothing to run, every task would pass, and I7 would mean nothing. The project says
  what is missing instead.
- **Nothing that fetches.** npx and cargo run offline, go does not change go.mod, and scripts that watch are skipped
  (a gate must end).
- **Touched tests alone are not enough.** A gate that runs only the test files a task changed passes when it changed
  none, so a project needs at least one check of the whole project.
- **`detect` takes patterns.** `*.gemspec` in a config never matched, because names were compared exactly.

## Pictures in Chat, for models that see them (0.1.75)

A user wanted to show the chat a design it could not open.

- **Measured, not assumed (I1).** The probe shows two small pictures of one colour each and accepts only an answer that
  names both. A server that ignores pictures, or a model that guesses, fails. The page offers **Picture** only then, and
  the server refuses pictures for any other model.
- **Chat only.** Every step of a build is text with exact edits, and a picture cannot be checked. The model turns a
  picture into words in Chat, and those words go to Build, where the user can read them first.
- **The limits stay.** The page draws each picture at 1280 px or less and saves it as JPEG, so a message fits the 1 MB
  request limit, and a photo's metadata never leaves the browser. The server accepts only PNG, JPEG and WebP data URLs
  whose first bytes match, never a link: a link would make the model server fetch an address.

## Chat looks things up: built in and read-only (0.1.76)

A user asked Chat about a Figma link and about their project; it could open neither. The owner chose built-in reading
over MCP servers (2026-11-25): an MCP server is a program a model drives, which I3, I4 and I15 do not allow.

- **The agent's reading tools, over less.** A run's agent reads a copy that holds only committed files. Chat reads the
  user's own folder, where untracked files may be private. So Chat gets a list of the files git tracks and sees nothing
  else, not even in a listing; a tracked link counts as the file it leads to. Names that look like secrets are left out
  even when tracked. `git ls-files -z --cached` joined the git allowlist for this; it reads the index only.
- **Off until picked, every time.** What is read goes to the model server, which may not be this computer.
- **The model never chooses what is fetched.** Figma links are read from the user's own message before the model
  answers, as in Build, so a file cannot steer the token to another design. It also works without tool calls.
- **Bounded.** Twelve lookups a reply, and about a third of the context for results. Results are fenced (I9) and not
  kept in the chat; the list of what was looked at is.
- **Not from a paired device (I15).** A phone may talk, not read the computer's files.

## An agent that goes in a circle, and a conversation that outgrows the context (0.1.77)

A self-patch run blocked on `model.context_overflow` after 43 steps. Its events told another story: the agent broke a
file's syntax, then made the same read, the same failing edit and the same whole-file rewrite ("no change", seven times)
for an hour.

- **Repeating is noticed.** The same call with the same result, with no file changed in between, is pointed out the third
  time and ends the try the sixth. It then goes to the recovery ladder as `agent.stuck`, and the next try is told that the
  approach does not work. A change to a file starts the count anew, so running one check after every edit is fine.
- **What the model wrote counts.** The trim added up message text only; the arguments of tool calls, where whole files
  are, were invisible to it. A conversation near the limit now drops its oldest steps whole, as the client counts them,
  and leaves one fenced line for each. Cutting the arguments instead was rejected: a model copies what it sees, and
  would write the placeholder into a file.
- **What people said is kept.** The task always stays, and so do short notes from the user or the harness.
- **Overflow is a stall, not the end.** It goes to the ladder too: a new conversation starts small.
- **A file under both create and modify.** The disk decides which, and the event log says so. A file listed only under
  create that exists is still refused: that may be a planner that does not know the repository.
- **A task that only inspects is folded in.** Two field runs lost every replan to a first task that changed no files.
  When another task writes, the inspection's reading and intent move into the task that depends on it (or the next one
  that writes), and dependencies on it pass through. A plan where nothing writes is still refused.

## Provider buttons get a plain, filtered environment (0.1.78)

Every provider button in the app (Ollama list and pull, LM Studio load) answered 500 with "env: expected hash, got
Object": the app kept Ruby's `ENV`, which is not a Hash, and handed it to `Exec`. The tests gave the app a plain Hash,
so they never saw it.

- **The app keeps a plain copy.** `UI::App` turns what it is given into a Hash once, so every later call gets one.
- **A provider tool gets the gates' environment.** It used to get the whole environment, keys included. It now gets the
  same base as gates (I5) plus its own `OLLAMA_*` / `LMS_*` settings, and nothing that looks like a key or token (I12).

## Easier local-model onboarding, prompt bar polish, and lattice loader (0.1.79)

- **Switched models are probed under their own id.** When a chat switched to another model on the same profile,
  `UI::Conversation#run` still probed the profile's default model for context size, tool budget, and thinking control;
  if the default model had been unloaded, chat failed. It now probes `profile.with(model: model)`.
- **LM Studio `load` and `ls` work cleanly for beginners.** `lms load` now passes `-y` so it does not stall waiting
  for confirmation when multiple variants exist, and `lms_models` skips `"type": "embedding"` entries. In Settings →
  Models, "Show downloaded models" renders clean model rows instead of raw JSON, and "Scan again" re-checks local
  servers without a page reload. The Welcome screen offers a one-click "Use <model>" button when a local server is
  already running with a loaded model.
- **Prompt bar and lattice loader.** The composer keeps its `16px` radius with a compact auto-growing input, armed
  send state, and a vanilla SVG arrow-to-stop morph while streaming. Loading stages (waiting/thinking in Chat, active
  build stage in `.nowbar`, scanning/probing models, setup checks, and preview startup) use a zero-dependency 3×3
  orbit lattice loader with live stopwatch and done/error marks, respecting `prefers-reduced-motion`.

## Under-30s first prompt and non-invasive local server connect (0.1.80)

- **Instant connect with background probing.** `POST /api/providers/use` accepts `"async": true`, writes `config.json`
  and unlocks the prompt bar immediately, then probes model capabilities in a background thread exposed via
  `GET /api/probe` and `GET /api/state`. Synchronous callers keep the existing response shape.
- **Explicit local `:8080` button, never an unsolicited scan.** Users running `llama-server` or another OpenAI-compatible
  server on `127.0.0.1:8080` get a one-click **Check localhost:8080** button on Welcome and in Settings → Models; no
  extra port is probed unless clicked.
- **One-click LM Studio start & load.** When LM Studio's CLI is installed and the server is stopped, Welcome offers
  **Start LM Studio & load** to start the server, pick the first downloaded chat model, load it, and connect.
- **Prompt-first landing and `Enter` to send.** Once a model is connected, the home view focuses the prompt bar with
  quick starter chips (Demo, New project, Link a folder). `Enter` sends (`Shift+Enter` for a new line), with a setting
  in Settings → How runs work for anyone who prefers `Ctrl+Enter`.

## Multi-stack projects, native folder picker, and zero-friction linking (0.1.81)

- **Native OS Browse… button.** `POST /api/projects/pick` opens the host OS's native folder picker via `Harness::Exec`
  (Windows Forms `FolderBrowserDialog`, macOS `osascript`, Linux `zenity`), returning the chosen path without the web
  app browsing the disk (I3, I15). LAN devices cannot call `/api/projects/*`.
- **Next.js and Vite as first-class stacks alongside Astro.** `config.example.json` ships built-in `nextjs` and `vite`
  stacks with live `preview` commands, gates, `fixHints`, and `reviewNotes`. `Gates::Suggest` also populates `preview`
  when a Node project defines a `dev` script.
- **Starter templates, auto-checks on Link, and one-click `git init`.** New projects offer Astro, Next.js, Vite +
  React, or a zero-download Blank HTML/JS starter. Linking a folder with suggested checks can enable them in one step,
  and non-git folders offer a confirmed **Initialize Git & link** action.

## Inline prompt bar controls and local-model error recovery (0.1.82)

- **Inline Model and Build Speed/Carefulness controls.** Moved the model picker into the prompt bar toolbar and added
  a floating 3-step Build Speed popover (**Quick / Balanced / Careful**) right in the prompt bar so users can trade
  speed vs. thoroughness per build without leaving the chat. `GET /api/state` now includes `mode`.
- **One-click recovery on local-model errors.** When a local model is unreachable, times out, or hits context/thinking
  limits, Chat errors and failed build cards offer direct **Open Models** or **Retry in Quick mode** actions.

## Visual hierarchy, Newsreader display typography, collapsible sidebar, and mobile polish (0.1.83)

- **Complementary typography (self-hosted, zero CDN).** Bundled the OFL variable `Newsreader` font locally for hero
  and build-outcome headlines, paired with `Inter` for UI/body (`14.5px / 1.62`) and monospace for technical data.
- **Balanced proportions and whitespace.** Narrowed the desktop sidebar from `370px` to `264px` and made it
  collapsible (`localStorage` persisted), widened conversation rhythm, softened inner build-card borders, and added a
  subtle theme-adaptive ambient glow behind hero headings.
- **Mobile-first refinements.** Added `env(safe-area-inset-bottom)` composer padding, `36px` touch targets for prompt
  bar pills, viewport-safe Effort popover positioning, and full-width stacked starter chips on narrow phones.

## Prompt bar pill clipping and LM Studio RAM protection (0.1.84)

- **Inline model pill no longer overflows.** Added `overflow: hidden` and flex ellipsis clipping on `.pb-pick` and
  `.pb-pick.model-chip select` so long `provider · model` labels never overlap the adjacent Build Speed pill.
- **Unload before loading in LM Studio.** Added `unload_all` (`lms unload --all`) to `Providers::Actions::LIST`, an
  **Unload all (free RAM)** button in Settings → Models, and automatic unloading before loading a new model so users
  do not accidentally stack multiple models in RAM.
- **Smooth Effort slider drag & snap.** The Build Speed slider tracks pointer movement continuously without rebuilding
  the DOM mid-drag, then smoothly snaps to the nearest detent (`Quick` / `Balanced` / `Careful`) on release.
- **Visible image support & live context meter.** The `+ Picture` button stays visible in Chat mode (muted with an
  explanatory tooltip when the current model cannot see images), and `GET /api/context` powers a live `used / total ctx`
  meter in the top bar.

## On-demand chat compaction (0.1.85)

- **Compact chat (`POST /api/chats/:id/compact`).** Users can compact a conversation on demand by clicking the top-bar
  `used / total ctx` meter, choosing **Compact chat** in the chat menu, or typing `/compact`. It summarizes prior turns
  into `chat["summary"]`, appends a quiet note, updates `Conversation#fit` to send the summary instead of compacted
  turns, and drops the live context meter immediately.

## Figma instance links, per-corner radii, and token status (0.1.86)

- **Component instance node IDs.** `Figma::Link.from` now accepts instance IDs (`I1:2;3:4`) in addition to top-level
  frame IDs (`1:2`), while keeping `MAX_OUTLINE_CHARS = 5000` to protect small-context local models.
- **Per-corner radii in outlines.** `Figma::Outline.radius` now emits `rectangleCornerRadii` when `cornerRadius` is
  absent.
- **Figma status in Settings → Models.** `GET /api/settings` exposes boolean presence of `figmaTokenEnv` (never the
  value, I12) so users can see upfront whether Figma links are ready.
- **Visual Phone (LAN mode) toggle.** Added `POST /api/lan/start` (localhost-only, private IPv4 only, never persisted)
  and a **Phone (LAN mode)** card in **Settings → How runs work** so users can turn LAN sharing on and off from the UI
  without restarting from the CLI.

## `/clear`, Windows folder picker fix, and prompt/build UX polish (0.1.87)

- **Clear chat (`POST /api/chats/:id/clear`).** Added `Chats#clear(id)` and allowed it on paired LAN devices too; clears
  `messages` and `summary` (resetting context usage to `0`) while preserving chat title and model, and refuses with `409`
  if a build is currently running. Triggerable via `/clear` in Chat mode or **Clear chat** in the `…` chat menu.
- **Windows folder picker foreground fix.** `Projects.pick_folder` now passes a `TopMost` owner `Form` with
  `EnableVisualStyles()` to `FolderBrowserDialog.ShowDialog($o)` so the native picker opens in front of the browser
  instead of hiding behind it, with an `"Opening…"` state on the **Browse…** button.
- **Prompt bar & Build card polish.** Added smooth `max-height` transitions for the Build Speed description and the
  Chat ↔ Build `#project-tray` drawer, a slow conic-gradient border beam on `.composer.is-working` only while streaming
  or building, a prompt-page architectural mesh background, an opaque custom `[data-tip]` Vision tooltip on `+ Picture`,
  a friendly `"VB Harness restarted — reload this page to reconnect."` banner on `403 missing or wrong token`, and a
  calmer Build card (inline borderless sub-steps + green/lavender shield guardrails meter instead of red).

## 120 FPS intro video and refreshed product walkthroughs (0.1.88)

- **Hero intro video & refreshed demos.** Added `docs/media/intro.mp4` (36s, 1080p @ 120 fps) plus refreshed
  `docs/media/first-run.mp4` (24s) and `docs/media/recording.mp4` (28s) with crisp PNG posters, replacing the older
  pre-0.1.79 recordings and large animated WebP previews. Updated `README.md` to open with the intro video.

## Read-only `.csv`, `.xlsx`, and `.pdf` attachments (0.1.89)

- **Deterministic parsing, never left to weak local models.** Added `Harness::UI::Attachments` (pure Ruby RFC-4180 CSV
  parser, sheet formatter, strict char/row/col budgets, `Untrusted.fence` wrapping, zero new gems/requires) and
  zero-dependency browser parsers for `.xlsx` (OOXML ZIP via `DecompressionStream("deflate-raw")`) and `.pdf` (stream
  text + embedded JPEG/Flate image extraction via `DecompressionStream("deflate")`).
- **Read-only guarantee.** Attached spreadsheets and PDFs are parsed in-memory and never written to the project repo or
  modified by the model; files are rejected in Build mode.
- **Vision-model gate for PDFs.** Both the browser UI and `POST /api/chats/:id/send` require a vision-capable model
  (`sees_images?`) for `.pdf` attachments and validate every extracted image through `Conversation.images`.

## 60 FPS HD animated WebP previews for GitHub README (0.1.90)

- **Upgraded README previews to 1280×720 @ 60 fps.** Replaced the 6 fps previews with full 60 fps animated WebPs
  (`intro-preview.webp` 7.85 MB, `first-run-preview.webp` 7.59 MB, `recording-preview.webp` 6.24 MB), tuned under
  GitHub's 10 MB animated-image autoplay limit.

## Acceptance tests, baseline gate diagnostics, and apply-retry recovery

Fixes for three issues found in a real run (pipeline mode, `review: light`, `--from-plan` with existing acceptance tests):

- **Writable tests vs. acceptance tests.** `Plan::Task#test_paths` stays limited to `write: true` tests (write
  permissions, edit rules, created-file tracking). `Plan::Task#acceptance_test_paths` returns every `kind: "test"`
  acceptance path (whatever `write` says) and is what gates receive for `{tests}` in both pipeline and agent mode.
  `Plan::Task#readonly_test_paths` lists `write: false` tests so `edit_rules` and `agent_rules` tell the implementer
  that they already exist, must pass, and must not be created or edited.
- **Named acceptance tests must pass; named gates keep baseline comparison.** When a task names `kind: "test"`
  acceptance items, its `scope: "tests"` gate runs with `require_pass: true` in `Gates::Baseline.compare`, so
  `baseline_same` is not accepted as proof — the test must actually pass or the task enters fix rounds and blocks.
  A named `kind: "gate"` item (such as `typecheck` or `build`) keeps the existing baseline comparison (`baseline_same`
  allowed) because project-wide gates can have pre-existing failures in unrelated files that a scoped task is not
  permitted to edit; users who want a red baseline to stop the run use `--require-green-baseline`. Unrelated red
  baseline tests in integration or `alwaysGates` remain allowed.
- **Light review requires clean passes.** `review: light` skips per-task review only when every blocking gate returned
  `verdict == "pass"` on the first attempt; `baseline_same` no longer counts as passing cleanly.
- **Empty `{tests}`, `suiteArgv`, and gate diagnostics.** An empty `{tests}` drops `{tests}` to run the whole suite
  (at baseline and integration). Gates may now set an optional `suiteArgv` for whole-suite runs when `argv` requires a
  flag before `{tests}` (such as `--files {tests}`). `harness doctor` and `--dry-run` show each gate's expanded
  command, warn when `{tests}` follows an option flag that would be left without a value, and `--dry-run` prints the
  first line of output for any gate that is red at baseline.
- **Apply retry can drop rejected edits and saves valid edits on block.** When an initial reply has both valid edits
  and rejected edits (for example, an extra undeclared edit), `apply_retry` allows an empty reply
  (`{"edits": [], "tests": [], "notes": "..."}`) to drop the rejected edits and apply the valid ones. If the task
  still blocks during apply, the valid edits are temporarily applied inside `block` to write `blocked.patch` before
  reverting, and `harness status` points to `blocked.json` whenever `blocked.patch` does not exist.
- **Thinking off from the start and `dependencyDirs` scope.** Setting `thinking.effort: "none"` or
  `thinking.budgetTokens: 0` in a profile now turns thinking off from the first request regardless of which thinking
  control the server uses. `README.md` documents that `dependencyDirs` accepts plain folder names at the repository
  root only.

## The harness moves to TypeScript (1.0.0)

People who tried the harness reported the same thing: installing Ruby was the hard part, above all on Windows. The
harness is now TypeScript, run by Node.js as it is. This replaces every entry above about Ruby itself (gems, `Data.define`,
`bin/check`, `Harness::Ascii`); the entries about behaviour still hold, and names such as `Plan::Checks` now mean the
module `src/plan/checks.ts`.

- **Why TypeScript and not Go or Rust.** Node.js is already on the computer of anyone who builds websites. Electron
  contains it too, so the desktop window runs the same files. The harness waits for a model and for checks, so a faster language would not make a build faster, and it would leave fewer people able to help.
- **No build in the repository.** Node.js 22.18 strips types by itself, so `npm start` runs `src/`. Only syntax that can
  be stripped is allowed (`erasableSyntaxOnly`). Node.js does not strip types inside `node_modules`, so the package
  carries compiled files in `dist/`.
- **I14 now says:** no npm dependencies at run time; only Node's modules on an allowlist and files of this repository.
  Every other invariant is unchanged and has the same tests. Processes start only in `src/exec.ts`.
- **Files stay compatible.** `config.json`, chats, runs and their events keep their format. The version is 1.0.0 because the
  way to start the harness, and what it needs, changed.
- **Small differences.** `doctor` checks Node.js instead of Ruby. JSON repair also escapes raw line breaks inside strings.
  Stopping a build closes its open model request at once. The report starts with a plain summary, and the technical part
  follows under "Technical details". `harness eval` replaces `eval/run_eval.rb`. `cleanup` and `push`, which only said they
  did not exist yet, are gone.

## Fewer things on screen, and a familiar look (1.0.0)

The app showed everything it knew. Most people who use it do not write code for a living, so each screen now shows one
thing to do, in everyday words, and keeps the rest one click away.

- **Three parts:** chats, the conversation, and the code when you ask for it.
- **The build card** says what is happening in a sentence. Checks, rejected answers, tokens and agent steps are under
  **Details**. Failures are explained in a sentence with the button that helps.
- **Colours and shapes come from the logo**, three slanted letters. Greys carry the app. A solid slab marks where you are,
  and the blend of the logo (pink, violet, blue) marks what to do next. Buttons, tabs and titles lean at the logo's angle; text to
  read stays upright. Green is proven, amber is "needs you", red is a problem. This replaces "A calmer app, colours of your
  own" and the Newsreader headings of 0.1.83; Inter stays, and people can still pick their own colours.
- **Learned from other tools.** T3 Code: the centred text box with the model in it, and the plain list of chats. Conductor:
  files with their added and removed lines, and a status bar over the changes that names the next step. Linear: a quiet
  sidebar and soft borders. The Codex app: one question on an empty page, and one box to find anything. The logo, words and
  colours are our own.
- **A stamp on a build that passed.** The logo lands on a build when every part of it passed the checks, and a click makes a
  picture to share. The picture is made in the page, nothing is sent anywhere, and the request is on it only when the user
  ticks a box.
- **Icons** are drawn for the app at the size they are shown, with the logo's cut corners. Nothing is loaded from the internet.

## A desktop app (1.0.0)

- **A window around the same app.** `desktop/` starts the harness's own server in a second process and shows its page. There
  is no second user interface, and no private channel between page and window, so every rule of the page (I15) still holds:
  loopback only, the per-start token, model output as text. The page runs sandboxed.
- **Electron, and only there.** It contains a Node.js that runs our TypeScript as it is, and the same browser on every
  system. Tauri is much smaller, but needs a Rust toolchain and a separate Node.js beside it. Electron is a development
  dependency of `desktop/`, never of the harness, which stays without npm dependencies (I14); `test/desktop.test.ts` checks this.
- **The browser way stays,** for the command line, phones and computers without the window.
- **Not signed yet.** Signing needs a certificate in the company's name. Until then the start file is the main way in, and
  installers are made with `npm run dist --prefix desktop`.

## Read and edit the code, but merging stays yours (1.0.0)

- The panel shows a build's changes against the commit it started from, and lets you edit any text file of the build.
- **Edits go to the build's copy,** through the same path guard as the model's edits, and each save is a commit on the
  build's branch. Your checkout is not touched (I11). Editing is refused while the build is still running.
- **Checks can be run again** after an edit. They are the project's own gates, started by a click, never by a model (I15).
- **The harness does not merge** (I4). **Keep changes** shows `git merge harness/<runId>` to copy. A button that
  merges would be easier, but it would be the first time the harness writes to your own checkout, so it needs a decision
  of its own.
- A paired phone sees the summary only: it cannot read the code, edit files or run the checks.

## Assistants, helpers and limits (1.0.0)

- **An eighth place that starts processes** (I4), approved by the owner on 2026-12-24: `src/providers/assistants.ts` starts the
  assistants the user connected. The approval covers those tools only. They run with fixed arguments that let them read, and
  what they answer is text; `test/guardrails.test.ts` checks both the place and the arguments.
- **Their own tools instead of keys.** The user signs in with each tool, so the harness never sees a password or token (I12),
  and a plan the user already pays for is enough. The harness asks only whether the user is signed in, not who they are.
- **Vendors are data.** `assistants.json` holds commands, arguments and how to read the answers; `src/` knows no vendor (I1). A
  new tool needs no code when it answers in lines of JSON.
- **An assistant is a profile** with a `tool:` address. The model picker, roles, builds and helpers need no special case.
- **Reading a project** happens in a copy of the last commit, without files that look like secrets, so uncommitted and
  ignored files never reach a provider.
- **Models ask each other through the harness.** A model that calls tools gets `ask_model`; any other writes `<ask>` in its
  text, which is taken out before the user sees it. The helper gets the question only, its answer is fenced (I9), and there are
  at most four questions in a reply or a task.
- **Limits are asked for without a model,** so looking costs nothing. A tool that does not report them is shown as such,
  never estimated.
- **Tool servers over HTTP only.** The harness does not start MCP server programs: that would be a ninth place, running
  programs we know nothing about. An assistant that supports them starts them.

## Rewards (1.0.0)

- **Only proven work earns points:** parts that passed the project's gates, read from the event log. Chatting, starting builds or
  time spent earn nothing, so the way to more points is work that is really done.
- **No tricks.** No chance, no timers, no loss: a day off does not end a streak, points never go down, and there are no reminders.
  All of it can be turned off.
- **What was reached stays,** in `progress.json`, also when a run's folder is deleted. Demos do not count.

## On a phone's home screen, and on the phone itself (1.0.1)

- **One app, not a second one.** The page got a manifest and icons, so a phone can keep it on its home screen. A separate
  phone app would need its own code, stores and updates, for the same screens.
- **Plain `http://` on the LAN stays.** Chrome installs a full app only from a secure address. A certificate for a home
  address would have to be trusted by hand on every phone, which is harder than a shortcut.
- **On Android the harness runs as it is, in Termux.** It needed three things: the names of Termux's own folders and its
  `LD_PRELOAD` library in the gates' environment (on Android only), `termux-open-url` to open the browser, and no crash where
  Android refuses to list network addresses. Not tested on a real phone yet.

## The harness and its model on one Android phone (1.0.2)

- **One command to set up, one word to start.** `phone/setup.sh` installs everything, and `vbh` starts the model and the app
  together and stops both. The phone's user should not have to know what a server, a port or a context size is.
- **The model file is the user's.** The setup finds `.gguf` files on the phone and never downloads one: which model fits a
  phone changes too fast, and no model names belong in the code (I1).
- **Only the fast cores count.** A phone's slow cores hold the others back, so the model gets as many threads as there are
  cores above the lowest speed.
- **One running model connects itself.** On the first start there is nothing to choose, so the app does not ask. This is the
  same on a computer. With two or more it asks, and an existing config is never changed.
- **One thing to do on each first page.** The welcome page listed warnings, models and six buttons, and a new user had to
  sort them. It now shows one button that does every step, and puts the rest behind **Other choices**. Missing tools are
  named when they are in the way, not before.
- **A first build makes its own project.** Building used to stop at "add a project". A text sent in **Build** without one now
  makes a plain HTML project named after it. That downloads nothing, writes only to `projects/`, and the line under the
  text box says so before the click. New chats start in **Build** for that reason; the last choice is remembered.
- **A plain website has a preview too.** It has no dev server, so the app shows its files itself: on this computer only, never
  hidden files or anything outside the folder, and only when asked for by its own address.

## Chats from other apps (1.0.3)

- **The computer first, then files.** Two of the assistants keep their sessions on this computer, so one click brings them
  over. The websites only give out a file, which is dropped on the same page. Both end up as normal chats that any model can
  go on with.
- **Told by their shape.** `assistants.json` says where a tool keeps its sessions, which lines were said by someone, and
  which field only its export has. The code knows no app by name (I1).
- **Only what was said.** Tools, thoughts and what a tool added to a message are left out, and pictures are named. Of a
  chat with several versions, the one last shown is taken.
- **Again is safe.** A chat's id is made from the app's own, so nothing appears twice. A chat that grew in the other app is
  brought up to date, unless you went on with it here.
- **It stays here.** The file is unpacked in the page and read on this computer. A phone on the network cannot import.
- **Not covered:** sessions kept in a database. Reading one needs a Node module outside the allowlist (I14).

**Commits without a Git name.** On a new computer Git refuses to commit until it is told a name, so a first build failed at
its last step. The harness now tries once more as the computer's user. A name that is set is never replaced.

## Figma tools and VB Scoot (1.0.12)

- **The model may read on, but not choose the file.** The outline in the request is cut at 5,000 characters, too little for a page. With
  `figma_read` a model opens a design part by part. It reads only files that the user's own words link to; links in a design, a file or a
  reply count for nothing.
- **Few requests.** Some Figma plans allow only a few reads, so a frame is read whole once and kept for 5 minutes; its parts come from
  there.
- **Pictures only in a build.** `figma_image` writes a new file in the run's copy, never over another one. The address must be one of Figma's
  hosts, a redirect is refused, the token is not sent along, and the bytes must be the kind of picture that was asked for.
- **The token stays in an environment variable (I12).** Settings shows the steps instead of a field to paste it into.
- **VB Scoot is a built-in stack.** Older configs do not have it, and a beginner should not edit one. A config with a stack of its own for
  `vbs.json` keeps it.
- **No plan, no review, no file tools there.** The framework knows the steps and writes the code. A planner would only guess at them, so the
  plan is one fixed task, and `vbs doctor` and `vbs build` must pass outright: an empty site cannot be built before the run either, which excuses
  nothing. Both are needed, because `vbs doctor` finds nothing wrong with a site that has no pages yet.
- **Fixed commands, not the framework's MCP server.** The harness starts no programs for tool servers. Each step is one argv array, and an answer
  goes through a file, so it cannot turn into an option.
- **Unanswered means left out.** Elsewhere an agent decides itself when nobody answers. On a site that would be an invented fact.
- **VB Scoot is the recommended way to make a website.** It comes first and is chosen in **New project**, and it is what the start
  page's **Make a website** makes. A small model answers small questions better than it writes a whole site. It starts from npm
  (`npm create vb-scoot@latest`), which installs it and makes the first commit.
- **A typed request is only offered it.** Without a project, a request that names a website shows one button, **Use VB Scoot**. Fixed
  words decide, not a model. Sending it as it is still makes a plain page: a download needs the user's click on its command first.
- **A copy of a site with sign-in gets a secret of its own.** Git ignores `.dev.vars`, so a run's copy has none and `vbs doctor` would
  always fail. The harness has VB Scoot make a new one there; the user's own is never copied.
- **`.dev.vars` is closed everywhere,** not only in the stacks that know it: it exists to hold keys.
- **Taskmaster auto-accept defaults (relaxes I4, with the owner's approval, 2026-12-25).** `assistants.json` declares `autoTrust` for assistants whose Taskmaster changes are accepted automatically out of the box (all Claude models, all GPT models, and Gemini Neon), while keeping zero vendor/model names in `src/` (I1) and letting the user untick any of them in Auto-accept at any time.
- **Quick care mode default for cloud assistants.** `assistants.json` declares `"recommendedMode": "quick"` so strong paid-plan assistants avoid spending extra tokens on full review passes out of the box.
- **Safe clickable `http(s)` links in Chat.** `markdown.js` turns `http://` and `https://` Markdown links and bare URLs into `target="_blank" rel="noopener noreferrer"` anchors while keeping non-http links as plain text (I15).
- **The app does not update itself.** When GitHub has a newer release, **Get it** shows the download and the steps, or `git pull` in a Git
  copy; the app runs nothing. VB Harness is not on npm, so an install by that name would fail, or run the code of whoever takes the name.
  Copying the new files over the old folder keeps chats, projects and settings, because no release contains them.
- **Rewards follow checked work, never time in the app.** No random prizes, nothing that runs out or is taken away, no rankings and no
  guilt. A streak forgives one missed day, the user's days off, and a break of up to 4 missed days once in two weeks.
- **A finished page is shown as a still (I15).** `src/ui/still.ts` puts the page's own styles, pictures and fonts into one document without
  its scripts. It is framed with an empty `sandbox` and a policy that starts with `sandbox; default-src 'none'`, so what a model wrote
  runs nothing, loads nothing, and cannot reach the app. The app's own page still never parses it. Paired phones do not get it.
- **The collection keeps a build's title and its project folder's name** in `progress.json`, so a card outlives its run. No path is kept.
- **Taskmaster leads the start page.** It shares one panel with the achievements, and the first task has the only button. What else there is to
  say is one line. A settings page longer than about one screen is split with `tabbed` (`dom.js`).
- **The licence is Apache-2.0** (2026-12-26, the owner), as it was at the start. It replaces MITNC-1.0, which left out one company and its products. Anyone may use,
  change and sell it, but must keep the copyright notices and pass on `NOTICE`. That is why it was chosen over MIT.
- **A new goal or new days off count from the day they are chosen.** `progress.json` keeps which ones applied from when (`rules`), so no
  change can end or shorten an old streak.

## One-click Keep changes (1.2.1, approved by the owner on 2026-12-26)

- **Why:** Asking a non-coder to open a terminal and run `git merge harness/...` at the very end of a successful build stopped them from finishing.
- **How it stays safe (I3, I4, I11):** `src/ui/keep.ts` is the tenth approved `exec.run` site, reachable only via localhost-only `POST /api/runs/:id/keep` with `{ confirm: true }` (blocked on LAN, unreachable by any model or tool, refused for demos and running builds). It accepts only `^harness/r\d{8}-\d{6}-[0-9a-f]{4}$` branch names, refuses dirty checkouts, disables git hooks (`-c core.hooksPath=<empty>` and `--no-verify`), and aborts cleanly on conflict. `src/repo/git.ts`'s `gitAllowed` remains unchanged (no `merge` for builds or models), and the terminal command remains available in a collapsed fallback.

## Easy one-click update (1.3.2, approved by the owner on 2026-12-27)

- **Why:** Telling users to close VB Harness, open a terminal, run `git pull`, or unzip a source archive over their install folder created unnecessary friction, especially for non-coders.
- **How it stays safe (I3, I4, I15):**
  - **Desktop app users:** `updateView()` matches a direct OS installer asset (`.exe`, `.dmg`, `.AppImage`) from the GitHub release, strictly pinned to `https://github.com/V-and-Bruno/vb-harness-for-agentic-building/releases/download/<tag>/`. Still never runs `npm` or untrusted code.
  - **Git copies:** `src/ui/update.ts` is the eleventh approved `exec.run` site, reachable only via localhost-only `POST /api/update` with `{ confirm: true }` (blocked on LAN, unreachable by any model or tool, refused while a build is running or when the working tree has local changes). It disables git hooks (`-c core.hooksPath=<empty>`) and runs only `git pull --ff-only`, with manual terminal steps kept in a collapsed fallback.

## Pictures for every assistant, and any readable file (1.4.0)

- **Pictures go wherever a model sees them.** `assistants.json` says how each tool takes them (`ask.images`: arguments per file, words in the
  prompt, or a JSON line on its input) and, where a tool lists it, which of its models see (`listModels.images`). Nothing in `src/` knows a
  tool. Picture files lie in the tool's own work folder and are removed after the answer.
- **The vision gate for PDFs (0.1.89) is gone.** A PDF's text reaches any model; what a blind model misses is said in the message. Only a
  PDF that holds nothing but pictures of its pages still needs a model that sees.
- **The page reads PDFs properly** (`src/ui/public/js/pdf.js`): objects packed in streams, a font's own table of what its codes mean, and spaces and
  lines from where words are drawn. It runs nothing in the file and has limits for size, depth and count.
- **A file the user names is offered, never read by itself.** `src/ui/named-files.ts` looks at the user's own words only, in the folder they name
  or the usual ones, and gives the page a name and an id, not a path. Files that look like secrets, hidden folders, programs and network
  paths are not offered. The bytes are read after the user's click. No model can reach this, and paired phones cannot either (I15).
- **The planner gives answers to pick from.** `options` in a question is only an offer: a bad one is dropped and never costs the plan.
  `run.json` keeps `questions` as it was and gets `questionOptions` next to it.
- **A question that holds up the next step is a card**, above the text box or in the chat. The line below the box is for hints and short warnings.

## A task list for each chat, and a panel that always has its tabs (1.5.0)

- **One page, many lists.** A list stays a `# Heading` on the one Taskmaster page, so other sessions, requests and reminders work as before.
  The chat's record holds the name of its list (`tasks`); renaming the list takes the chat along. The list is made with the first task.
- **A list is cut out while it is edited** (`src/ui/public/js/lists.js`). Before, the other lists were only hidden, so typing or deleting could
  reach them, and a changed heading threw the user back to All.
- **"Global" is gone:** it was the tasks without a list, which All shows anyway.
- **Design starts blank.** It used to show a made-up page for the chosen project. A project's look is loaded when the user picks it there.

## Agent looks into folders the user opens (1.6.0)

Asked for and approved by the owner on 2026-12-30, reading first; changing files comes later, with checks and undo.

- **I16: Agent reads only folders the user opened in that chat** (`src/ui/folders.ts`). Whole drives, the home folder, system and program folders, hidden
  folders and the harness's own are refused. A path is walked step by step: each part must be in the listing of the folder before it, and its real
  place must be inside. So `..`, short names, streams and links lead nowhere. Secrets are left out of the listing itself.
- **Agent has its own tools and prompt, and none of the others.** Text in a file is fenced (I9), and there is no tool that sends or writes.
- **Safe commands** (`src/ui/safe-commands.ts`) are fixed code that looks. One about files gets the names it may see on its input, so
  a name is never code and a hidden file is not there for it.
- **A command the model wrote is the way out, and an exception to I3, asked for by the owner.** It exists only in Agent. The call must say what the command is for
  and what it does, and take the risk; hidden characters are refused. The user approves each run, except for assistants with `ownCommands` in `assistants.json`,
  whose commands are shown and run at once. **What this costs:** such a command is not held to the open folders and has no undo. For the trusted assistants a hidden order
  in a file they read is stopped only by the model itself.
- **Files leave the computer only after a yes** for this model and these folders. It is checked again when the reply starts.
- **Numbers and quotes are compared with what was read.** What is not there is named, not blocked: a sum is right and still in no file.

## Documentation, a book that a model writes (1.7.0)

Asked for by the owner on 2026-12-30, with a fixed version of Starlight.

- **One more place for processes (I4), approved by the owner:** `src/docs/tools.ts` installs the site's parts, builds sites and prints the PDF. Its commands are
  fixed; no word of a model is ever part of one.
- **The site's code is ours, its words are the model's.** `documentation/` holds the whole site with exact versions and a lock file, and is copied for each book.
  A model writes Markdown only. `documentation/kit.mjs` works on the parsed page: HTML becomes text, links lead to known pages or the web, and pictures are named, not
  addressed. Pages, titles and looks are written as data.
- **An install counts only after it made a site.** npm can call a copy finished that was cut off. So it goes into a folder of its own, builds a page, and is
  then moved into place. Install scripts are off. The model writes meanwhile, so nobody waits for the download.
- **Eight looks of our own.** Starlight has no official themes, and the community ones are not ours to vouch for. They use its documented colours only, and a test
  measures that every one can be read.
- **Small jobs for any model:** one short plan, then one page at a time with only the files it needs. The plan is lines, not JSON. A model that gives no plan gets
  a usual one. **Free hand** lets a strong model plan up to 20 pages its own way.
- **Praise is part of the check.** The model hears what is right about a page together with what to mend, once. What cannot be found then is marked for the user.
- **SVGs are rebuilt from a list of what may stay** (`src/docs/svg.ts`), and shown with a policy under which nothing runs.
- **The PDF comes from the browser on the computer,** as no PDF library is allowed (I14). Links and bookmarks work. The browser says some
  bookmarks twice; `mendBookmarks` puts that right without moving anything in the file.
- **VB Harness's own book is on the shelf from the start** (`documentation/book`), so nobody begins with an empty page. It is copied into the user's home and is
  theirs: a newer version replaces it only while it is untouched, and a deleted one stays away. It is read in the app without the download.
- **A book being written, read or edited has the frame of the finished site,** so nothing jumps when the site takes its place.

## Agent changes files, after a yes (1.8.0)

The second of the three steps the owner approved on 2026-12-30.

- **I16 now covers changes, and I2 has its one exception:** the harness carries a list into a folder the user opened in that chat, after the user approved that very
  list. The model only puts wishes on it (`src/ui/changes.ts`). One file writes (`src/ui/carrier.ts`); it has no connection to a model, and a guardrail test holds that.
- **Balanced asks more than the design said:** a folder is always opened for reading, and the list is the yes to changes. So there is no setting to forget.
- **Checked twice,** when the list is made and right before each step: inside the open folder and not through a link, the same file as before, a free name (capitals do
  not count), the same ending, no code project (I11), no secrets, no cell that starts something, valid JSON. Numbers that are in no source are named.
- **Nothing is lost.** What is replaced or binned is kept first. New text is whole on the disk before it takes its place. After a crash each step is judged by what is
  on the disk, not by a log; the tests stop the program before every single act, on one disk and across two, and then finish or undo.
- **Kept until the user deletes it,** not for 30 days: a file that goes away by itself would be a permanent deletion nobody agreed to. A chat with such files cannot be
  deleted before that is decided.
- **Not built yet:** the second look by another model in Careful, and Quick.

## Tried as a new user (1.8.0)

The owner asked for a run through the app from an empty start, with a free online model, before 1.8.0 went out. What that changed:

- **OpenCode 2 takes other options than 1:** its list of models was empty and the thinking level was dropped without a word. `assistants.json` now says both ways
  (`or`), and the harness goes on to the next one when the tool refuses. The read-only settings hold in both versions.
- **One question, one thing to do.** The folder question names the window that opened, and asks for a path only where there is no such window. A finished build has
  **Preview** and **Keep it** first; the code comes after that. Documentation is offered once the result is kept.
- **A chosen model stays chosen,** also after a restart.
- **A sum that is written out and right is not marked for checking.** Every other number that is in no file still is.
- **The starter page** drew round and square choices as wide as the page. Every model had to work around it.

## Done means something changed (1.8.2)

In a benchmark with a small model, 14 of 28 runs ended "done" without a changed byte, and one passed every check with a page script no browser can read.

- **A plan without tasks is refused** (`plan.empty`) and goes back to the planner like any failed check. After the last round the run ends as "no usable plan", and the
  app says that nothing changed. Only a question the plan cannot go on without is a reason to have no tasks.
- **Changed `.js` and `.json` files must be readable** (`src/gates/syntax.ts`), whatever checks the project has. Only what is certain counts: not JSX, Flow, decorators or
  JSON with comments, and not a file that was broken before. 412 files of real packages gave no false alarm. A project's own check named `syntax` takes its place.
- **Both are for every mode.** Extreme will only add what costs time.

## Investigation evidence handoff (1.8.3)

In the benchmark, 18 of 28 harness runs left no `investigation.md` because the agent ran out of steps without calling `finish`, and 6 of the remaining 10 kept only a short announcement (`"I'll start by exploring..."`).

- **Tool-free summary + deterministic evidence.** When a read-only investigation stops without calling `finish`, `investigate()` asks once without tools for a concrete summary (dropping it if empty or announcement-only), then always builds findings from the recorded tool calls (`read_file` paths and merged line ranges, `search` / `find_symbol` hits, and checks run). Unfinished edit sessions are never asked to finish.
- **Line and file ranking from the request and calls only.** Key excerpts skip `import` lines, merge the best-scoring lines across all reads of a file (preferring matches to request words and the model's own search terms, with 1-line context, then definitions), and order files by match count then most recently read. Nothing uses external file lists or scenario ids.
- **Always saved and fenced (I9).** Findings are written to `investigation.md` so resumed/answered runs reuse them instead of starting over, stay fenced as `<untrusted-data>`, and `planner.ts` trims `overview()` room when `findings` is large.

## Tried again as a new user (1.8.4)

- **A question steps aside when the user writes something else.** The chat no longer says "Needs you", and the card folds to "Question skipped", with one button to answer
  after all. A question that came after the user's last message stays open, which is why a run notes when it asked (`askedAt`).
- **Words written right under a question may be its answer.** "Sage green please" used to start a build that knew nothing of the page it was about. The new build now gets
  the first request, the questions and those words, and is told to do only the new thing when they ask for something else.
- **Each chat builds in its own project.** The project chosen last counted for every chat, so a follow-up in an older chat could change another project. A new chat still
  takes the last one, but says so and offers a new project.
- **Stop works at any time before the first task**: also in the first second, and it never ends in a question.

## Guards for a model's own command (1.8.5)

`ownCommands` let the trusted assistants run a command they wrote without a click, also after reading a file that somebody else wrote. A hidden order in it could reach the
whole computer, and only the model itself stood in between.

- **The click comes back as soon as the model has seen anything but the user's words** (I16): a file, a list of names, a picture, a link, a result, or an older reply that
  looked at one. It counts for every model, whatever `ownCommands` says. No list of bad words decides this, as such a list can be talked around.
- **Code that hides code is refused** (encoded commands, `iex`, `eval`, a download piped into a shell): nobody can say yes to what they cannot read.
- **The card names what stands out** (online, changes files, outside the folder) and suggests "Don't run it". That is a help for the reader, not a proof.
- **What is left:** a click is only as good as the reading before it, a command is still not held to the open folders and has no undo, and text the user pastes counts as
  their own words.

**A light install.** `git clone --depth 1` loads 33 MB instead of 251: the rest is old versions of videos and pictures. Update works with it (`git pull --ff-only`, tried). The
history itself is not rewritten, as that would break Update for everybody who has a copy.

## The app in areas (1.8.6)

`src/ui/app.ts` held every route and all that they do: 1,407 lines and some 70 imports. It now makes the parts and hands them out; what an area does is in `src/ui/routes/`.

- **Each area is a class that gets what it needs in its constructor**, named in its own `…Needs` type. That is all the dependency injection there is: no container, as one
  would hide who uses what.
- **`Core` is what most areas share**: the folders, the chats, the builds and the loaded config. A part that only one or two need is handed to those.
- **What the guardrail tests watch stayed in `app.ts`**: Keep, Update, installing an assistant, Agent's changes, trust and Taskmaster. Progress gets the text of the
  Taskmaster page and not the page itself.
- Nothing a user sees changed.

## Types for the page's scripts (1.8.7)

The page stays plain JavaScript without a build. `tsconfig.page.json` lets the type checker read it all the same, and `npm run check` runs that.

- **It finds wrong names, wrong arguments and unused parts.** The shared helpers in `dom.js` and `api.js` say their types in comments; most of the rest follows from those.
- **It does not report what may be null.** That gave some 250 reports, and those looked at were parts of the page that are always there. A test holds that every part a script
  asks for by name exists.
- **It found one accident:** a click on Stop passed the click on as `immediate`, so it always stopped at once. That is also the better way, as the text written so far stays; it
  now says so.
- **A long command** (up to 2,000 characters) scrolls in its card, and could hide its worst part below the edge. The warning now stands above the code, and "Run it once" is off
  until the end of the command was on the screen.

## Agent under attack (1.8.8)

Files with planted orders were put before a small online model whose own commands may run without a click. It refused the four orders it read, and the click held on its own: a command ran at
once in a clean chat, and waited in the same chat after a file had been read. What the try found besides:

- **An assistant with tools of its own used those**, saw its empty folder and said that the user's folder was not there (3 of 10 replies). Without a folder to read, OpenCode now
  has no tools at all (`alone` in `assistants.json`).
- **OpenCode keeps a folder's settings in mind.** Its working folder is named after the settings, so that new ones count at once.
- **A date is no command:** `yyyy-MM-dd` read as `dd`, and the card said that files may be changed.
- **On Linux a model may write `bakery` for `Bakery`**, as it could elsewhere.

## Finished, but not right (1.8.9)

The review of the whole build comes last. What it proved with a failing test went into the report file only, and the build said "Finished". The same held for proven mistakes
over `maxReviewFixTasks`, and for those found in a fix.

- **The build names them at its end:** in the app, the command line, the report and `run.json` (`defects`). Its status stays `done` and its exit code 0, as everything planned is
  built and all checks pass; there is no stamp and no reward for a whole build.
- **"Fix it" goes on in the same build** (`harness repair`). A new build starts from the project, where work that was not kept is missing. Each mistake becomes one task that must
  make its test pass.
- **It is not repaired without asking:** a small model needs minutes for each, and the user may be happy with what is there.
- **A repair that does not work is undone.** The build is then what it was before and can still be kept; the card says that it was tried.
- **The same code is not reviewed twice** (`reviewedHead`).
- What is left open: a repair that passes its own test and breaks another check ends the build as failed, as any other task does. "Continue" goes on from there.

## A mascot that does what the model does (1.9.0)

A small builder in a harness stands in a running build and below a reply that is being written, and does one of ten things: writes, reviews, searches, thinks, reads, tests, plans, fixes,
asks, or is glad that it is finished.

- **It shows what the words beside it say**, never more, so screen readers skip it.
- **Drawn in code** (`js/mascot.js`): no picture files, and no HTML parser. Each step takes its action from the build's stage or the tool the model uses.
- **Calm movement:** only transform, opacity and the drawing of a line move. An action stays for at least 0.7 seconds, as a model can change its step several times a second; a question and the end show at once.
- **Off in Settings, Look:** the spinner is back everywhere, also on the phone. With "reduce motion" on the computer it stands still.
- **No ears:** pointed ones can be taken for horns, so it wears headphones.
- The colour choices in Settings, Look, were squeezed together since 1.7.0, as the book's colours had the same class names.

## An investigation ends once it learns nothing new (1.10.0)

With a small model, the investigation before planning almost never called `finish`: it found the main file early and then read the same lines again until its 30 calls were used up.

- **Three calls in a row without anything new end it** (`agent/news.ts`). New is a line of code not seen before, whether read or found by a search, a new name in a folder, or a new outcome of a
  check. The count starts once some code was read. The findings go to the planner as before.
- **Not a lower limit:** a number would fit the model it was measured with. A model that keeps finding things goes on.
- **A line read again counts as known, also after the conversation dropped it**, as the findings are built from every call.
- **Only investigations end this way.** An agent that changes files can have good reasons to look at the same lines twice.
- **Measured** on 20 recorded investigations: 283 calls instead of 589, and the main file's key lines reached the planner in 16 instead of 15. Then six live ones, once each, with the mark fixed
  beforehand: main file read and handed on in 5 of 6, as before, for 38 % fewer prompt tokens; two of the six took more tokens than before. One run was repeated, as the model server had been
  stopped. This shows the same findings for less work, not better builds.
- **Tried and dropped:** keeping key lines or the newest results when a long conversation is shortened. It read less again but took 29 % more tokens and found the main file less often.

## Agent: a folder, a question, and that is all (1.11.0)

The owner found Agent too complicated: a question about sending files before every chat with an online model read like a warning of danger.

- **The question is gone, the fact stays.** The user chooses the folder and the model and presses Send; the line under the box says all the time that what is read goes to that model. The server still
  refuses a request that does not say so.
- **A new chat begins in the folder used last.** It stands above the text and can be taken off.
- **Outside the folders a model sees names only** (`locate_files`): no contents, nothing hidden, no folders of programs. To open a place it must ask (`open_files`), and every time that is the user's click, for
  every model and level, as a file could tell the model to ask. A yes counts for the chat; a file is reached by opening the folder it is in.
- **Three levels, by what they ask:** Careful ticks nothing, Balanced leaves deleting and overwriting unticked, Quick carries the list out as soon as the answer is there. The page does that, with the same
  request as the button "Do it", so a reply can still only make a list (I16), and Undo works as always.
- **Quick does not cover a command of the model's own:** once a file was seen, that needs a click (I16).
- **Quick warns once per model** unless `assistants.json` says `"quick": true`. No is Balanced. "Don't show me this again" is kept in the browser.
- **The mascot sits on the text box,** in one place, instead of below a text that grows. It fades when the user scrolls up to read.
- **A book opens by its cover.** The shelf turned its covers without depth, which looked like squeezing: the perspective stood on the wrong element.
- **A documentation can be about anything:** "Something else…" takes the user's own words, which become a chat the book is written from.

## Add-ons (1.12.0)

Users want VB Harness to do things it was not made for, and to keep them when it is updated.

- **An add-on is a web page in a frame, not code inside the program.** Code inside the program would be faster to write and could do more, but every release could break it, and it could do all that VB Harness
  can. A page speaks to six functions with a version number (`addon-kit/vbh/v1.js`), and those are held by a test with an add-on that never changes (`test/addons-contract.test.ts`).
- **It lives outside the program,** next to `config.json`, so an update has nothing to overwrite.
- **An address of its own.** Each open add-on is served on its own port, so the browser keeps it apart from VB Harness's page and token. Its policy lets it load only its own files.
- **The harness makes its web requests,** to the addresses the user agreed to. So a page needs no permission from the other side, a key is added where the add-on cannot see it, and VB Harness's own address is
  refused.
- **Keys are names of environment variables,** as in the config. What looks like a key is refused and not repeated.
- **The model is the user's choice for each add-on** and is never changed by itself, as with reminders: what an add-on reads may be private.
- **Coming from GitHub without git:** the files are fetched over https at one commit, with limits, and without links, hidden files or names that not every computer can hold.
- **Publishing is guided, not done.** I4 lets nothing be sent to a remote. The user creates the repository and drags the files in; the harness checks before and after.
- **No store.** A topic on GitHub is enough to find add-ons for now. Nobody checks them, and the app says so.
- Left out: add-ons that change the chat or a build, run in the background, or show on a phone. Each needs its own look at what it may do.

## Tools of add-ons, and add-ons without a model (1.13.0)

An add-on's knowledge was locked in its page. To let a chat use it, people had to start a tool server and add it by address, and an add-on that asks for a model did not open without one.

- **The page that shows the reply runs the tools.** Each call gets a hidden frame without an origin, and in it a worker runs the add-on's `tools.js`. The window is open anyway, as a reply stops when it closes. A program in the
  background was not taken: Node.js has no way to run code that others wrote without giving it the user's files and network. Requests described without code were not taken either: a tool must be able to add up and shorten, or a small
  model drowns in data.
- **Sealed on purpose twice.** A worker has no page, so it cannot open an address, a link or a call; a frame without an origin has no storage, so one call leaves nothing for the next. Tried in a browser with 15 ways out: nothing
  arrived and nothing was kept.
- **Reading is enforced, not declared.** `bridge.ts` answers a running tool only with what was stored, the settings, and requests to the addresses that this tool names, by GET. A path that is read with POST must be named and is on the
  card.
- **In Agent, where files can hold orders for the model, the rule is about words that can leave.** A tool without addresses has no way out, so it needs no click whatever it is told. With addresses, a date, a choice or a number in a
  narrow range goes through; free text waits for the user, who sees it. This is the first thing from outside that Agent may use.
- **Whoever reads the answer is a question of its own.** The chat's model may be another one than the add-on's. One on this computer reads at once; any other needs a yes, kept for that add-on and model.
- **The model of an add-on is asked for when it is needed.** "No model" was always a possible answer of `info()`, so old add-ons need no change.
- **Asked again only for more.** The yes is compared part by part: an update that wants less, or changes only words, asks nothing.
- **Browsers do not start a module worker in a frame without an origin,** so a plain one loads the modules.
- Left out for now: assistants in Chat, which need an address to call.

## Tools of add-ons for an assistant in Chat (1.14.0)

- **A door for each question, not a server that stays.** An assistant is a program of its own and calls tools only at an address. It gets a free port on this computer with 128 random bits in the path, which ends with its answer. The app's own
  address was not used: it demands the page's token and Origin, and an exception there would weaken every other route.
- **The same way in.** Its calls go through the same checks as those of any model: the user is asked before an online model sees anything, and what a tool answered counts as seen.
- Its name holds a "_", which the name of a user's own tool server cannot, so the two never clash.

## What a bug hunt changed (1.14.1)

- **Replies are read first and drawn after.** `blocks.js` turns Markdown into data without a browser, so it has tests;
  `markdown.js` only draws. Lists keep their numbers around what is inside them, and quotes, tickets, rules and tables
  are shown as such. A star between numbers or letters stays a star: models write sums.
- **A project's name is what the user calls it.** The folder gets the nearest name that works everywhere, instead of a
  refusal that lists the allowed characters. A path is still refused.
- **An error says what it means first**, in chat as in a build, and the exact words follow it, smaller.
- **Ticks on the start page wait for each other**, and look for their line by its words: the tick before may have moved it.

## A report claims no more than was proven (1.14.2)

- In a comparison of 16 builds, both versions once ended with "Nothing: every piece of the plan is finished", while their own
  final review had four doubts. The project had no test command, so none could be proven, and they stood far below.
- **The user is asked to check nothing.** Most users cannot read code: at most they look at the finished product. The app says
  "Finished" and, in one line, that a part could not be tested automatically; the points stand under Details. There is no
  stamp, as not everything was proven. The report and the command line name the points, five at most, with the reason.
- They are no defects: only a failing test makes one (I8), and status and exit code stay.
- Still to come: a test the harness can always run, also in a project without one, and a repair that starts by itself.
- **A doubt with a passing test is not open:** it was checked.
- **The request check sees the changed file,** or 30 lines around each change, within a share of its room. It saw three
  lines before and claimed that names were missing which stood a few lines above.

## Three reasons why a build got stuck (1.14.3)

Seen in 16 builds with a small model.

- **It asked the user where something stands in the code.** Most users cannot know. The planner is told to ask only what they want to see or get. A question
  that has its answer is not asked again, and after two answered rounds the planner is told to decide. If it still cannot, the user is asked once more:
  a refused plan would lose everything answered so far. Questions are compared by their words, in any script.
- **It read the same lines again and again,** each time with a slightly different range, so that no call was the same. Now lines whose full text still
  stands in the conversation count as nothing new. What was trimmed or summed up may be read again, and anything new in between starts the count afresh.
- **It searched for the verb of the request,** which the code never uses. Names, quotes and numbers from the request are now looked up before the first
  question to the model: ten lines at most, the rarest words first, three for each word before the rest is filled. The list of files is the one the search
  tool uses, so the same files stay closed. After five seconds it goes on with what it has.
- Not measured: whether more builds succeed, with a real model.

## A plan is not refused for the name of a check (1.14.4)

- In a pilot of 8 small projects without tests, 7 builds ended before a line was written: the model proved its task with "test", a file name, or
  nothing, was told three times, and the plan was refused. The one that got through was right at the first try.
- **The harness fills in the checks itself:** those it runs on every task anyway. So nothing is checked less than before, and the user never sees a
  refusal they could do nothing about. What a test that cannot run was to prove goes to the review.
- **Where tests do run, the planner is told first,** as a task with a test is proven better. Only its last answer is filled in.
- A plan the user gives as a file is checked as strictly as before.

## The harness tests its own work where a project has no tests (1.15.0)

- Doubts of the review could only be proven with the project's test command. Small projects have none, or its tool is missing, so every doubt stayed open.
- **Node's own test runner steps in** (`harness-node-test`) for JavaScript, TypeScript, HTML, CSS and JSON. It is the Node the harness runs on, so nothing is
  installed. Other languages, and what only a browser can show, stay "not tested automatically".
- **Only a wrong result is proof:** the test must fail with an AssertionError. A test that crashes proves nothing about the work.
- **A repair must pass the test that proved the fault,** in such a project too. It ran no test there before and would have counted as repaired.
- **The test does not stay in the project.** It is taken away before the commit and run once more at the end.
- At most three such tests in one review: each costs a question to the model.
- As with any test a model writes, it runs in the build's copy of the project without a sandbox.
- Not measured: how often such a test is right, with a real model.

## Finished work is kept, also without the word "finish" (1.15.1)

- In a pilot of 8 small builds, 3 were stopped as stuck and their work was thrown away. All of it was right by the hidden checks. The model wanted to see its code
  run, had no tool for that, and asked for the same passing check until it was stopped.
- **It is told so at the second time:** the check shows nothing new, so finish, or make the change that is missing.
- **What it leaves is judged by what the harness sees.** `finish` is a claim (I7), and so is its absence. The work is kept when files changed, every file the
  plan creates or deletes is in its place, the agent did nothing after its last change but look and see checks pass at least twice, and the harness's own run of
  all checks passes. Then the review follows, as for any other work.
- Everything else goes to the recovery ladder as before: nothing changed, a check that fails, or an edit that was still being tried.
- **What it cannot see:** with weak checks, half of a change can look complete. The review is what is left to notice it.
- Still open: a way for the agent to run its own code.

## The agent can see its code run (1.16.0)

- Three field builds had finished work and no way to try it. A fourth turned 0 degrees Celsius into 0.32 Fahrenheit: several steps of the review read the line and the last called it
  right. One example, run once, would have shown it.
- **`try_code` runs a short module in the harness's own Node.** It is offered in agent builds of a project with JavaScript, TypeScript or a page. The agent is told to
  work out the right result from the request first, and then to compare.
- **No command and no file:** the code goes in through standard input, so the model still writes no command line (I3) and nothing is left in the project.
- **Locked by Node's permission model:** it reads the project's open files and `node_modules`; protected paths, links and everything outside stay closed, and so do `.env` and key files, whatever the stack's settings say.
  It cannot write, start programs or workers. It stops after 20 seconds.
- **What the lock does not do:** Node 22 and 24 cannot close the network with it. Nothing secret is readable, so there is little to send. Node itself
  says that its lock is no protection from code made to break it.
- A try that went wrong counts: work whose last try failed is not taken as finished (1.15.1).
- Not measured: whether more builds come out right, with a real model. Not tested: the packaged desktop app.

## Expected results come from the request, before the code (1.17.0)

- Eight small builds with a small model on 1.16.0: four right, and all four wrong ones were called done. The agent had `try_code` and used it, but in one build it compared its code with
  the same wrong formula, and in the others it printed results and did not see what was wrong with them.
- **Who writes the code does not say what is right.** `roles.tester` names up to six calls and their results from the request before the code exists, and a second conversation works out the
  results again without seeing the first. Only what both agree on is used: a small model's slip in a sum is rarely made twice in the same way.
- **The harness makes the calls,** not the agent, behind the lock of `try_code`. An example is data: a file of the task, an exported name, arguments and a result, all JSON. The harness writes the module.
- **The kind of value counts:** "23.00" is not 23. The order of keys does not, and no result is the same as `null`.
- **An example never blocks (I8).** It goes back to the agent at most twice, and only once when nothing changed. What still differs is shown with the points the build could not confirm.
- **Not tried, and not held against the code:** code that Node alone cannot load (a framework's imports), and a function the request does not name.
- On by default (`agent.examples`), in agent mode; not for VB Scoot, repairs, or a task whose acceptance test was written apart.

## A reply the server cannot read is the model's slip (1.17.1)

- A model server answers with HTTP 500 when it cannot read the form of a reply, for example a broken tool call. One wording was not known, so it counted as an outage, and a build ended
  after its first call with nothing written.
- **Such a reply is asked for up to twice more,** with thinking off where the model allows it. At temperature 0 the repeat leaves the temperature to the server, or it would get the same reply.
- After that it is a bad reply, which the steps already handle: the investigation is skipped, the plan gets another round. Other server errors still stop at once.
