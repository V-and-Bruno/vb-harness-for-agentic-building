// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { Chats } from "../src/ui/chats.ts";
import { ConfigError } from "../src/errors.ts";

test("archived set/unset/persistence/unknown-id", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "chats-archive-"));
  try {
    const chats = new Chats(dir);
    const chat = chats.create();

    // Default: archived is undefined in get(), summaryOf() and list().
    assert.equal(chat.archived, undefined);
    assert.equal(chats.get(chat.id).archived, undefined);
    assert.equal(chats.summaryOf(chat.id)?.archived, undefined);
    assert.equal(chats.list().find((s) => s.id === chat.id)?.archived, undefined);

    // setArchived(true) sets archived, updates summaryOf/list, and persists.
    const archived = chats.setArchived(chat.id, true);
    assert.equal(archived.archived, true);
    assert.equal(chats.get(chat.id).archived, true);
    assert.equal(chats.summaryOf(chat.id)?.archived, true);
    assert.equal(chats.list().find((s) => s.id === chat.id)?.archived, true);

    // setArchived(false) removes archived, updates summaryOf/list, and persists.
    const unarchived = chats.setArchived(chat.id, false);
    assert.equal(unarchived.archived, undefined);
    assert.equal(chats.get(chat.id).archived, undefined);
    assert.equal(chats.summaryOf(chat.id)?.archived, undefined);
    assert.equal(chats.list().find((s) => s.id === chat.id)?.archived, undefined);

    // Reload from a new Chats instance: persistence holds for both states.
    const reloaded = new Chats(dir);
    const reloadedArchived = chats.setArchived(chat.id, true);
    assert.equal(reloadedArchived.archived, true);
    assert.equal(reloaded.get(chat.id).archived, true);
    assert.equal(reloaded.summaryOf(chat.id)?.archived, true);
    assert.equal(reloaded.list().find((s) => s.id === chat.id)?.archived, true);

    const reloadedUnarchived = chats.setArchived(chat.id, false);
    assert.equal(reloadedUnarchived.archived, undefined);
    assert.equal(reloaded.get(chat.id).archived, undefined);
    assert.equal(reloaded.summaryOf(chat.id)?.archived, undefined);
    assert.equal(reloaded.list().find((s) => s.id === chat.id)?.archived, undefined);

    // Unknown chat ID throws ConfigError.
    assert.throws(() => chats.setArchived("c20260101-000000-000000", true), ConfigError);
    assert.throws(() => chats.get("c20260101-000000-000000"), ConfigError);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
