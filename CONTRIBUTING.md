# Contributing

Thanks for helping. A few rules keep the harness safe and model-agnostic:

- **No npm dependencies at run time.** Only Node's own modules on the allowlist in `test/support/guard-scan.ts`, and
  files of this repository. TypeScript and Node's types are the only development dependencies.
- **Subprocesses** only through `src/exec.ts`, as argv arrays. No `node:child_process` anywhere else, no shell.
- **No model names** in `src/` or `prompts/`. Model details belong in config profiles and probe results.
- **Nothing personal or secret** in any file: no local paths, usernames, hostnames, keys or tokens. Use
  placeholders such as `/path/to/repo` and `http://127.0.0.1:8080/v1`.
- Every source file starts with the SPDX and copyright header lines.
- **TypeScript that Node runs as it is:** types only, no `enum`, `namespace` or parameter properties, and imports with
  their `.ts` ending. The app's page (`src/ui/public/`) is plain JavaScript modules, with no framework and no build.
- Data from outside (config, model replies, files, requests) goes through one `parse` function that raises a precise
  error. Never cast it to a type.
- Comments say why, in a line or two; names say what.
- Commit messages follow Conventional Commits (`feat:`, `fix:`, `docs:`, `chore:`, `test:`, `refactor:`).

## Documentation

The documentation site, https://vb-harness.vandbruno.net, is built from this repository: its pages are generated
from `README.md`, `docs/cookbook/` and `docs/decisions.md`, and its images from `docs/media/`, by the import script
in [vb-harness-docs](https://github.com/Viktotovich/vb-harness-docs). Change the text here, not on the site.

## Checks

There is no hosted CI: checks run on your machine and again on a maintainer's before a merge.

1. Run `npm install` once, then `npm run check`. It needs Node.js >= 22.18 and git, and no model server, network or GPU.
2. Paste its three lines (`types`, `guardrails`, `tests`) into the pull request, with your OS and Node.js version. The
   pull request template has a place for them.
3. A maintainer runs `npm run check` on your branch before merging, on Windows and Linux where they can.

Please don't add GitHub Actions workflows. The guardrail tests in `test/guardrails.test.ts` must never be weakened
or deleted; if one blocks a change you need, open an issue first to discuss it.

By contributing you agree that your contribution is licensed under the MIT + NO CLAUDE License (MITNC-1.0).
