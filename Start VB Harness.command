#!/bin/bash
# SPDX-License-Identifier: LicenseRef-MITNC-1.0
# Copyright 2026 V and Bruno LLC
#
# Double-click this file to start VB Harness on macOS.
# It checks for Git and Node.js 22.18+. For each one that is missing it says what it is for and,
# only after you type y, installs it: Git with Apple's Command Line Tools, Node.js with
# Homebrew (https://brew.sh). If that is not possible it opens the official download page instead.
# The first time it also gets the app window (Electron, from npm; about 120 MB) into the desktop folder.
# Then it opens VB Harness in its own window. If the window cannot be set up, it opens in the browser.
# It never uses sudo itself; the Homebrew installer asks for your Mac password when it needs it.

set -u
cd "$(dirname "$0")" || exit 1

say() { printf '  %s\n' "$@"; }
ask() { local answer; read -r -p "  $1 Type y for yes or n for no: " answer; [[ $answer == [yY]* ]]; }
open_page() { say "The official download page opens instead: $1"; open "$1"; }
fail() { echo; say "$@"; echo; read -r -p "  Press Return to close this window. " _; exit 1; }

# A new Terminal window may not know where Homebrew puts its tools.
use_brew_paths() {
  local dir rest
  for dir in /usr/local/bin /opt/homebrew/bin; do
    [[ -d $dir ]] || continue
    rest=":$PATH:"
    while [[ $rest == *":$dir:"* ]]; do
      rest="${rest//:$dir:/:}"
    done
    rest="${rest#:}"
    rest="${rest%:}"
    PATH="$dir${rest:+:$rest}"
  done
  export PATH
}

node_ok() {
  command -v node >/dev/null &&
    node -e 'const [a, b] = process.versions.node.split(".").map(Number); process.exit(a > 22 || (a === 22 && b >= 18) ? 0 : 1)' 2>/dev/null
}

# /usr/bin/git is only a placeholder until Apple's Command Line Tools are installed.
git_ok() {
  local git
  git=$(command -v git) || return 1
  [[ $git != /usr/bin/git ]] || xcode-select -p >/dev/null 2>&1
}

# Makes sure Homebrew is there, installing it with its official installer after a yes.
brew_ready() {
  command -v brew >/dev/null && return 0
  say "Homebrew is missing. It is the usual way to install developer tools on a Mac."
  ask "Install Homebrew now (from brew.sh, it asks for your Mac password)?" || return 1
  /bin/bash -c "$(curl -fsSL https://raw.githubusercontent.com/Homebrew/install/HEAD/install.sh)" || return 1
  use_brew_paths
  command -v brew >/dev/null
}

# brew_install NAME FORMULA DOWNLOAD-PAGE
brew_install() {
  if ! ask "Install $1 now?"; then
    say "Skipped. You can install $1 yourself from $3"
    return 1
  fi
  if ! brew_ready; then
    open_page "$3"
    return 1
  fi
  say "Installing $1 with Homebrew."
  if ! brew install "$2"; then
    say "Homebrew could not install $1."
    open_page "$3"
    return 1
  fi
  use_brew_paths
}

echo
say "VB Harness" "=========="
echo

[[ -f src/cli/main.ts ]] || fail "This file has to run from the unzipped folder." \
  "Double-click the ZIP you downloaded, open the new folder and double-click \"Start VB Harness\" there."

use_brew_paths

if ! git_ok; then
  say "Git is missing. VB Harness uses Git to keep every change on its own branch, so a build can" \
      "always be undone. On a Mac it comes with Apple's Command Line Tools."
  if ask "Install Apple's Command Line Tools now?"; then
    xcode-select --install
    fail "A window from Apple opens: choose Install and wait until it says it is done." \
      "Then double-click \"Start VB Harness\" again."
  fi
  say "Skipped. Without Git, VB Harness can show you around but cannot build."
  echo
fi

if ! node_ok; then
  say "VB Harness runs on Node.js and needs version 22.18 or newer, which this Mac does not have yet."
  brew_install "Node.js" node "https://nodejs.org/en/download"
  node_ok || fail "VB Harness cannot start without Node.js 22.18 or newer." \
    "Install it from https://nodejs.org/en/download, then double-click \"Start VB Harness\" again."
  echo
fi

electron="desktop/node_modules/electron/dist/Electron.app/Contents/MacOS/Electron"
if [[ ! -x $electron ]]; then
  say "Getting the app window ready. This happens once and downloads about 120 MB."
  npm ci --prefix desktop --no-fund --no-audit && node desktop/node_modules/electron/install.js
  echo
fi
if [[ -x $electron ]]; then
  nohup "$electron" desktop >/dev/null 2>&1 &
  say "VB Harness opens in its own window. You can close this one."
  exit 0
fi

say "The app window could not be set up, so VB Harness opens in your browser instead." \
    "Keep this window open while you use it. Close it to stop VB Harness."
echo
node src/cli/main.ts ui ||
  fail "VB Harness stopped with an error; the message is above." \
    "If it says it cannot listen on port 4567, VB Harness is probably already open in another window."
