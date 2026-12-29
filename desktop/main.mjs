// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { BrowserWindow, Menu, app, dialog, nativeTheme, screen, session, shell, utilityProcess } from "electron";

// VB Harness as a desktop app: one window that shows the harness's own page, and the harness in a helper process beside
// it. The page gets no special powers here: it is sandboxed as in a browser, and links open in the user's own browser.

const HERE = path.dirname(fileURLToPath(import.meta.url));
const IS_MAC = process.platform === "darwin";
// build.appId in package.json. From its source folder the app has a name of its own: Windows remembers an icon by name.
const APP_ID = `net.vandbruno.vb-harness${app.isPackaged ? "" : ".dev"}`;
const BAR = 46; // the strip at the top of the page, --bar in app.css
const STOP_MS = 5000;
const BUSY = ["starting", "planning", "running"];

let win = null;
let server = null; // the helper process
let address = null; // where it serves the page
let leaving = false;
let isMoved = false; // the user moved or resized the window

/** Settings, chats and builds: beside the program when it runs from its source folder, else in the user's own folder. */
function homeFolder() {
  const given = process.argv.find((a) => a.startsWith("--home="))?.slice(7);
  const home = path.resolve(given ?? (app.isPackaged ? path.join(app.getPath("home"), "VB Harness") : path.join(HERE, "..")));
  fs.mkdirSync(home, { recursive: true });
  return home;
}

/** An app opened from the Dock does not know where Homebrew puts git and node. */
function environment() {
  if (!IS_MAC) return process.env;
  const known = (process.env.PATH ?? "").split(":");
  return { ...process.env, PATH: [...known, ...["/opt/homebrew/bin", "/usr/local/bin"].filter((d) => !known.includes(d))].join(":") };
}

function startServer(home) {
  return new Promise((done, fail) => {
    let said = "";
    server = utilityProcess.fork(path.join(HERE, "server.mjs"), [path.join(home, "config.json")], { cwd: home, env: environment(), stdio: "pipe", serviceName: "VB Harness" });
    server.stdout.on("data", () => {});
    server.stderr.on("data", (d) => { said = (said + d).slice(-2000); });
    server.on("message", ({ url, error }) => url ? done(url) : fail(new Error(error)));
    server.once("exit", () => {
      server = null;
      fail(new Error(said || "The harness did not start."));
      if (address !== null && !leaving) stoppedByItself(home, said);
    });
  });
}

async function stoppedByItself(home, said) {
  const { response } = await dialog.showMessageBox(win, { type: "error", message: "VB Harness stopped", detail: `Your chats and builds are saved.\n\n${said}`.trim(), buttons: ["Start again", "Quit"], cancelId: 1 });
  if (response === 1) return app.quit();
  await open(home);
}

async function stopServer() {
  const old = server;
  if (old === null) return;
  await new Promise((done) => {
    old.once("exit", done);
    old.postMessage("stop"); // it ends previews and checks before it goes
    setTimeout(done, STOP_MS);
  });
  if (server !== null) old.kill();
}

// --- the window ---

const boundsFile = () => path.join(app.getPath("userData"), "window.json");
function savedBounds() {
  try {
    const { x, y, width, height, maximized } = JSON.parse(fs.readFileSync(boundsFile(), "utf8"));
    if (![x, y, width, height].every(Number.isInteger)) return {};
    const { workArea: a } = screen.getDisplayMatching({ x, y, width, height });
    const isSeen = x < a.x + a.width - 100 && x + width > a.x + 100 && y >= a.y - 10 && y < a.y + a.height - 100; // that screen may be gone
    return { ...(isSeen ? { x, y } : {}), width, height, maximized };
  } catch {
    return {};
  }
}

function createWindow() {
  const { maximized, ...bounds } = savedBounds();
  const { width: w, height: h } = (bounds.x === undefined ? screen.getPrimaryDisplay() : screen.getDisplayMatching(bounds)).workAreaSize;
  const width = Math.min(bounds.width ?? 1360, w); // never larger than the screen, or its lower edge is out of sight
  const height = Math.min(bounds.height ?? 860, h - 8);
  const icoPath = path.resolve(HERE, "icon.ico");
  const pngPath = path.resolve(HERE, "icon.png");
  const winIcon = process.platform === "win32" && fs.existsSync(icoPath) ? icoPath : pngPath;
  win = new BrowserWindow({
    ...bounds, width, height, minWidth: 420, minHeight: 480, show: false, title: "VB Harness", icon: winIcon,
    backgroundColor: nativeTheme.shouldUseDarkColors ? "#171717" : "#ffffff",
    titleBarStyle: "hidden", trafficLightPosition: { x: 16, y: 16 },
    ...(IS_MAC ? {} : { titleBarOverlay: { color: "#00000000", symbolColor: "#8a8a8a", height: BAR - 1 } }),
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false },
  });
  // Run from its source folder, the program file is Electron's own: without this the taskbar and the Dock show its icon.
  if (process.platform === "win32") win.setIcon(winIcon);
  if (!app.isPackaged) {
    if (process.platform === "win32") {
      try {
        const shortcut = path.join(app.getPath("appData"), "Microsoft", "Windows", "Start Menu", "Programs", "VB Harness (Dev).lnk");
        shell.writeShortcutLink(shortcut, { target: process.execPath, args: `"${path.resolve(HERE)}"`, cwd: path.resolve(HERE, ".."), icon: path.resolve(HERE, "icon.ico"), iconIndex: 0, appUserModelId: APP_ID, description: "VB Harness" });
      } catch { /* taskbar still gets setAppDetails below */ }
      win.setAppDetails({ appId: APP_ID, appIconPath: path.resolve(HERE, "icon.ico"), appIconIndex: 0, relaunchCommand: `"${process.execPath}" "${path.resolve(HERE)}"`, relaunchDisplayName: "VB Harness" });
    } else if (IS_MAC) app.dock?.setIcon(pngPath);
  }
  if (maximized) win.maximize();
  win.on("resized", () => { isMoved = true; });
  win.on("moved", () => { isMoved = true; });
  win.once("ready-to-show", () => win.show());
  win.on("close", (ev) => {
    if (leaving) return;
    ev.preventDefault();
    void leave();
  });
  const { webContents } = win;
  webContents.setWindowOpenHandler(({ url }) => {
    if (url === "about:blank#show") { // the user clicked a notification: a page cannot bring back a minimized window itself
      if (win.isMinimized()) win.restore();
      win.focus();
    }
    if (/^https?:\/\//.test(url)) void shell.openExternal(url);
    return { action: "deny" };
  });
  webContents.on("will-navigate", (ev) => { if (address === null || new URL(ev.url).origin !== new URL(address).origin) ev.preventDefault(); });
  // An edit that is not saved keeps the page open in a browser; here the user is asked.
  webContents.on("will-prevent-unload", (ev) => {
    const answer = dialog.showMessageBoxSync(win, { type: "question", message: "Leave without saving?", detail: "Your changes to a file are not saved yet.", buttons: ["Leave", "Stay"], defaultId: 1, cancelId: 1 });
    if (answer === 0) ev.preventDefault();
    else leaving = false;
  });
  webContents.on("context-menu", (_, at) => contextMenu(at));
}

function contextMenu({ isEditable, selectionText, misspelledWord, dictionarySuggestions, editFlags: can }) {
  const items = [
    ...(misspelledWord ? [...dictionarySuggestions.map((word) => ({ label: word, click: () => win.webContents.replaceMisspelling(word) })), { type: "separator" }] : []),
    ...(isEditable ? [{ role: "cut", enabled: can.canCut }] : []), ...(isEditable || selectionText ? [{ role: "copy", enabled: can.canCopy }] : []),
    ...(isEditable ? [{ role: "paste", enabled: can.canPaste }, { type: "separator" }, { role: "selectAll" }] : []),
  ];
  if (items.length > 0) Menu.buildFromTemplate(items).popup({ window: win });
}

/** Close the window, after a question when a build is still going. */
async function leave() {
  const chats = address === null ? [] : await fetch(new URL("api/chats", address), { signal: AbortSignal.timeout(2000) }).then((r) => r.json()).catch(() => []);
  if (chats.some((c) => BUSY.includes(c.runStatus))) {
    const { response } = await dialog.showMessageBox(win, { type: "question", message: "A build is still going", detail: "Closing VB Harness stops it. What is finished is saved, and you can continue it later.", buttons: ["Close anyway", "Keep it open"], defaultId: 1, cancelId: 1 });
    if (response === 1) return;
  }
  if (isMoved || win.isMaximized()) fs.writeFileSync(boundsFile(), JSON.stringify({ ...win.getNormalBounds(), maximized: win.isMaximized() }));
  leaving = true;
  win.close();
}

async function open(home) {
  address = null;
  try {
    address = await startServer(home);
    await win.loadURL(new URL("#desktop", address).href);
  } catch (error) {
    const { response } = await dialog.showMessageBox({ type: "error", message: "VB Harness could not start", detail: error.message, buttons: ["Open its folder", "Quit"], cancelId: 1 });
    if (response === 0) await shell.openPath(home);
    leaving = true;
    app.quit();
  }
}

function start() {
  // The page may copy text and tell that a build ended; nothing else.
  const allowed = ["clipboard-sanitized-write", "notifications"];
  session.defaultSession.setPermissionRequestHandler((_, permission, answer) => answer(allowed.includes(permission)));
  session.defaultSession.setPermissionCheckHandler((_, permission) => allowed.includes(permission));
  Menu.setApplicationMenu(Menu.buildFromTemplate([...(IS_MAC ? [{ role: "appMenu" }] : []), { role: "editMenu" }, { role: "viewMenu" }, { role: "windowMenu" }]));
  createWindow();
  return open(homeFolder());
}

if (app.requestSingleInstanceLock()) {
  app.setAppUserModelId(APP_ID);
  app.on("second-instance", () => {
    if (win?.isMinimized()) win.restore();
    win?.focus();
  });
  app.on("window-all-closed", () => app.quit());
  let isStopped = false;
  app.on("will-quit", (ev) => {
    if (isStopped) return;
    ev.preventDefault();
    void stopServer().finally(() => {
      isStopped = true;
      app.quit();
    });
  });
  void app.whenReady().then(start); // Electron is ready only after this file has run to its end: no await here
} else {
  app.quit();
}
