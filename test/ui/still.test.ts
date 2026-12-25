// SPDX-License-Identifier: LicenseRef-MITNC-1.0
// Copyright 2026 V and Bruno LLC

import assert from "node:assert/strict";
import * as fs from "node:fs";
import { join } from "../../src/fsx.ts";
import { pageFolder, stillReply } from "../../src/ui/still.ts";
import { parallelTest as test, withDir } from "../support/helpers.ts";

const put = (dir: string, files: Record<string, string>): void => Object.entries(files).forEach(([name, text]) => {
  fs.mkdirSync(join(dir, name, ".."), { recursive: true });
  fs.writeFileSync(join(dir, name), text);
});

test("the still of a page holds its styles and pictures, runs nothing and loads nothing", () => withDir((home) => {
  const dir = join(home, "site");
  put(home, { "secret.png": "outside" });
  put(dir, {
    "index.html": `<html><head><meta http-equiv="refresh" content="0;url=https://example.com"><link rel="stylesheet" href="css/site.css"><link rel="stylesheet" href="https://example.com/x.css"><link rel="icon" href="a.png"></head>
      <body><h1>Fresh bread every morning</h1><script>alert(1)</script><img src="/a.png" srcset="b.png 2x" alt="Bread"><img src='https://example.com/t.gif'><img src="../secret.png"><img src=".env.png"></body></html>`,
    "css/site.css": `body { background: url(../a.png) } i { background: url("https://example.com/b.png") }`, "a.png": "PIC", ".env.png": "hidden",
  });
  const { headers, body } = stillReply(dir);
  const html = String(body);
  const picture = `data:image/png;base64,${Buffer.from("PIC").toString("base64")}`;
  assert.equal(html.split(picture).length - 1, 2, "in the page and in its styles");
  for (const gone of ["<script", "alert(1)", "example.com", "http-equiv", "srcset", Buffer.from("outside").toString("base64"), Buffer.from("hidden").toString("base64")]) assert.ok(!html.includes(gone), gone);
  assert.match(headers["Content-Security-Policy"] ?? "", /^sandbox; default-src 'none';/);
  assert.doesNotMatch(headers["Content-Security-Policy"] ?? "", /allow-|script-src|https?:/);
}));

test("only a page that shows something without scripts has a still", () => withDir((dir) => {
  assert.equal(pageFolder(join(dir, "none")), null);
  put(dir, { "index.html": `<body><div id="root"></div><script src="/main.js">long enough to look like words</script></body>` });
  assert.equal(pageFolder(dir), null);
  put(dir, { "dist/index.html": "<body><h1>What the build step wrote</h1></body>" });
  assert.equal(pageFolder(dir), join(dir, "dist"));
}));
