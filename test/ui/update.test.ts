// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as exec from "../../src/exec.ts";
import type { Env } from "../../src/exec.ts";
import { join } from "../../src/fsx.ts";
import { updateView } from "../../src/ui/update.ts";
import { parallelTest as test, withDir } from "../support/helpers.ts";
import { withUi } from "../support/ui.ts";

const REPO = "https://github.com/V-and-Bruno/vb-harness-for-agentic-building";
const GIT_ENV: Env = { ...process.env, GIT_AUTHOR_NAME: "Test", GIT_AUTHOR_EMAIL: "test@example.com", GIT_COMMITTER_NAME: "Test", GIT_COMMITTER_EMAIL: "test@example.com" };

async function runGit(args: readonly string[], cwd: string): Promise<void> {
  const res = await exec.run(["git", ...args], { cwd, env: GIT_ENV, timeoutSec: 20 });
  assert.equal(res.success, true, `git ${args.join(" ")} failed: ${res.stderr}`);
}

test("a newer release gives its own download, matching OS installer, and says whether this is a Git copy", () => withDir(async (tmp) => {
  assert.deepEqual(updateView({ tag_name: "v1.2.10" }, "1.2.9", tmp, "win32", "x64"), {
    current: "1.2.9", latest: "1.2.10", available: true, url: `${REPO}/releases/tag/v1.2.10`, download: `${REPO}/archive/refs/tags/v1.2.10.zip`, installer: null, folder: tmp, git: false,
  });

  const release = {
    tag_name: "v1.3.2",
    assets: [
      { name: "VB-Harness-Setup-1.3.2.exe", browser_download_url: `${REPO}/releases/download/v1.3.2/VB-Harness-Setup-1.3.2.exe` },
      { name: "VB-Harness-1.3.2-arm64.dmg", browser_download_url: `${REPO}/releases/download/v1.3.2/VB-Harness-1.3.2-arm64.dmg` },
      { name: "VB-Harness-1.3.2-x64.dmg", browser_download_url: `${REPO}/releases/download/v1.3.2/VB-Harness-1.3.2-x64.dmg` },
      { name: "VB-Harness-1.3.2-x64.AppImage", browser_download_url: `${REPO}/releases/download/v1.3.2/VB-Harness-1.3.2-x64.AppImage` },
      { name: "evil.exe", browser_download_url: "https://evil.example/VB-Harness.exe" },
    ],
  };
  assert.deepEqual(updateView(release, "1.3.1", tmp, "win32", "x64")["installer"], {
    name: "VB-Harness-Setup-1.3.2.exe",
    url: `${REPO}/releases/download/v1.3.2/VB-Harness-Setup-1.3.2.exe`,
  });
  assert.deepEqual(updateView(release, "1.3.1", tmp, "darwin", "arm64")["installer"], {
    name: "VB-Harness-1.3.2-arm64.dmg",
    url: `${REPO}/releases/download/v1.3.2/VB-Harness-1.3.2-arm64.dmg`,
  });
  assert.deepEqual(updateView(release, "1.3.1", tmp, "linux", "x64")["installer"], {
    name: "VB-Harness-1.3.2-x64.AppImage",
    url: `${REPO}/releases/download/v1.3.2/VB-Harness-1.3.2-x64.AppImage`,
  });
  assert.equal(updateView({ tag_name: "v1.3.2", assets: [{ name: "evil.exe", browser_download_url: "https://evil.example/evil.exe" }] }, "1.3.1", tmp, "win32", "x64")["installer"], null);

  fs.mkdirSync(join(tmp, ".git"));
  assert.equal(updateView({ tag_name: "1.3.0" }, "1.2.9", tmp)["git"], true);
  for (const same of ["v1.2.9", "v1.2.8", "0.9.99"]) assert.equal(updateView({ tag_name: same }, "1.2.9", tmp)["available"], false, same);
}));

test("an answer that names no plain version offers nothing", () => {
  for (const odd of [null, {}, "v9.0.0", { tag_name: 9 }, { tag_name: "v9.0.0/../../evil" }, { tag_name: "latest" }, { tag_name: "v9.0.0-rc.1" }]) {
    assert.deepEqual(updateView(odd, "1.0.0", "/x"), { current: "1.0.0", latest: null, available: false, url: `${REPO}/releases/latest` });
  }
});

test("POST /api/update requires confirmation, refuses dirty checkouts, and fast-forwards clean Git copies", () => withDir(async (tmp) => {
  const remote = join(tmp, "remote.git");
  const seed = join(tmp, "seed");
  const clone = join(tmp, "install");
  fs.mkdirSync(remote, { recursive: true });
  fs.mkdirSync(seed, { recursive: true });
  await runGit(["init", "--bare"], remote);
  await runGit(["init", "-b", "main"], seed);
  fs.writeFileSync(join(seed, "version.txt"), "1.3.1\n");
  await runGit(["add", "version.txt"], seed);
  await runGit(["commit", "-m", "v1.3.1"], seed);
  await runGit(["remote", "add", "origin", remote], seed);
  await runGit(["push", "-u", "origin", "main"], seed);
  await runGit(["clone", remote, clone], tmp);

  // Push a newer commit to the bare remote
  fs.writeFileSync(join(seed, "version.txt"), "1.3.2\n");
  await runGit(["add", "version.txt"], seed);
  await runGit(["commit", "-m", "v1.3.2"], seed);
  await runGit(["push", "origin", "main"], seed);

  await withUi(tmp, { installDir: clone, env: GIT_ENV }, async ({ post }) => {
    // Missing confirmation is refused
    assert.equal((await post("/api/update", {})).status, 400);

    // A changed file of VB Harness is refused
    fs.writeFileSync(join(clone, "version.txt"), "mine\n");
    const dirty = await post("/api/update", { confirm: true });
    assert.equal(dirty.status, 400);
    assert.match(String(dirty.json.error), /local changes/i);
    assert.equal(fs.readFileSync(join(clone, "version.txt"), "utf8"), "mine\n");
    await runGit(["checkout", "--", "version.txt"], clone);

    // The user's own files do not stand in the way, and stay as they are
    fs.mkdirSync(join(clone, "documentation/books/one"), { recursive: true });
    fs.writeFileSync(join(clone, "documentation/books/one/book.json"), "my book\n");
    const ok = await post("/api/update", { confirm: true });
    assert.equal(ok.status, 200, ok.body);
    assert.equal(ok.json.updated, true);
    assert.equal(ok.json.alreadyUpToDate, false);
    assert.equal(fs.readFileSync(join(clone, "version.txt"), "utf8").trim(), "1.3.2");

    assert.equal(fs.readFileSync(join(clone, "documentation/books/one/book.json"), "utf8"), "my book\n");

    // Second call reports already up to date
    const again = await post("/api/update", { confirm: true });
    assert.equal(again.status, 200);
    assert.equal(again.json.alreadyUpToDate, true);

    // An update that would write over a file of the user stops, and the file stays
    fs.writeFileSync(join(seed, "notes.txt"), "theirs\n");
    await runGit(["add", "notes.txt"], seed);
    await runGit(["commit", "-m", "v1.3.3"], seed);
    await runGit(["push"], seed);
    fs.writeFileSync(join(clone, "notes.txt"), "mine\n");
    assert.equal((await post("/api/update", { confirm: true })).status, 400);
    assert.equal(fs.readFileSync(join(clone, "notes.txt"), "utf8"), "mine\n");
  });
}));
