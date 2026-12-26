<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright 2026 V and Bruno LLC -->

# Connect Figma to VB Harness

There are two ways to use Figma with VB Harness, depending on whether you want VB Harness to **read** your designs (to build websites and apps from them) or also **make changes** inside Figma.

| What you want | How to connect | Can models edit Figma? |
|---|---|---|
| Paste any Figma link into Chat or Build and have VB Harness read colours, layout, text, and images | **Personal access token (`FIGMA_TOKEN`)** | No — strictly read-only |
| Let models work with your open Figma Desktop file directly (and optionally make edits in Figma) | **Figma MCP server** in Settings → Skills and tools | Optional — **Read only** by default, switchable to **Everything** |

You can use either one on its own, or both together.

---

## Option 1: Read designs from any Figma link (`FIGMA_TOKEN`)

Use this when you want to paste a Figma frame URL into a VB Harness chat or build request so VB Harness can inspect the design and export images from it.

### Step 1 — Create a read-only token in Figma
1. Open Figma and click the **Home** icon (the house icon at the very top-left, next to your open file tabs).
2. Click your **profile avatar** (top-left) → **Settings**.
3. Open the **Security** tab and scroll to **Personal access tokens**.
4. Click **Generate new token**, give it a name like `VB Harness`, and turn on **only one permission**:
   - Under **Files**: **Read the contents of and render images from files**
   - Leave every other permission **off**.
5. Copy the token (`figd_...`). Figma only shows it once.

### Step 2 — Give the token to VB Harness
VB Harness reads the token from an environment variable named `FIGMA_TOKEN` (it never saves tokens inside your project or `config.json`).

**Windows (PowerShell — current session):**
```powershell
$env:FIGMA_TOKEN = "figd_your_token_here"
```
To keep it across restarts on Windows, open **Start → "Edit environment variables for your account" → New…**, set Variable name to `FIGMA_TOKEN`, paste your token, click **OK**, and restart VB Harness.

**macOS / Linux:**
```bash
export FIGMA_TOKEN="figd_your_token_here"
```
Add that line to `~/.zshrc` or `~/.bashrc` to keep it across restarts, then restart VB Harness.

### Step 3 — Paste a Figma link in Chat or Build
1. In Figma, right-click the frame you want to build → **Copy/Paste as → Copy link to selection**.
2. Paste that link into VB Harness (Chat or Build) with a short note, e.g.:
   > Build the home page from this design: `https://www.figma.com/design/...`
3. VB Harness reads the design structure, colours, fonts, and images automatically — without modifying your Figma file.

---

## Option 2: Connect Figma MCP (inspect live & allow models to make changes)

Use this when you want models in VB Harness to talk directly to **Figma Desktop** — and optionally allow them to **make changes** in your open Figma file.

### Step 1 — Turn on the MCP server in Figma Desktop
1. Open the **Figma Desktop** app (the local MCP server is built into the desktop app).
2. Open any design file, switch to **Dev Mode** (or open Figma's top menu → **Preferences**), and turn on **Enable local MCP server**.
3. Figma Desktop now listens locally at:
   ```text
   http://127.0.0.1:3845/mcp
   ```
   *(If you use Figma's hosted remote MCP instead, its address is `https://mcp.figma.com/mcp`.)*

### Step 2 — Connect it in VB Harness
1. Open VB Harness → **Settings → Skills and tools → Tool servers**.
2. Click **Connect Figma Desktop** (this adds `figma` at `http://127.0.0.1:3845/mcp` in **Read only** mode automatically).
   - Or expand **Add a tool server**, choose **An address**, enter Name `figma` and Address `http://127.0.0.1:3845/mcp`, and click **Add**.
3. Click **Try it**. You should see a green confirmation listing Figma's available tools.

### Step 3 — Allow models to make changes in Figma (optional)
By default, VB Harness connects every tool server in **Read only** mode so models cannot modify your files by accident.

If you want models to create or edit frames, styles, or components in Figma:
1. On the `figma` card in **Settings → Skills and tools → Tool servers**, change **What it may do** from **Read only** to **Everything**.
2. Confirm the prompt (**Allow**).

You can switch it back to **Read only** or toggle `figma` off at any time.

---

## Troubleshooting

- **"Personal access tokens" isn't in my menu:** You're probably looking inside an open design file. Click the **Home** icon at the very top-left first, then click your avatar → **Settings → Security**.
- **VB Harness says Figma did not answer (`Try it` fails):** Make sure the **Figma Desktop** app is open and **Enable local MCP server** is turned on.
- **VB Harness says `FIGMA_TOKEN` is missing:** After setting an environment variable, close and reopen VB Harness so it picks up the new variable.
