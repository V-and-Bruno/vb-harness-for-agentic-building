#!/data/data/com.termux/files/usr/bin/bash
# SPDX-License-Identifier: LicenseRef-MITNC-1.0
# Copyright 2026 V and Bruno LLC
#
# Sets VB Harness up on an Android phone, inside Termux (https://termux.dev). It is safe to run again: it then updates.
# It brings Termux's packages up to date, installs Git and Node.js, puts the harness in ~/vb-harness, and adds the
# command "vbh". If no model server is running, it also installs llama.cpp and looks for a model file on the phone.
# It downloads no model and changes nothing outside Termux.

set -u
# The whole script is one function, so a download that breaks off half-way runs nothing.
main() {
  local home="$HOME/vb-harness" repo="${VBH_REPO:-https://github.com/V-and-Bruno/vb-harness-for-agentic-building.git}"

  say() { printf '  %s\n' "$@"; }
  fail() { echo; say "$@"; exit 1; }

  echo; say "VB Harness for Android" "======================"; echo
  [[ ${PREFIX:-} == *com.termux* ]] || fail "This script is for Termux on Android. On a computer, see the README."

  say "Getting Termux up to date, with Git and Node.js. This can take a few minutes."
  # Termux's main server first: "pkg" tries every mirror in the world before it starts.
  apt-get update </dev/null || pkg update -y </dev/null || fail "Termux could not reach its package server. Check the internet connection and run this again."
  # A new package next to old ones often does not start in Termux, so everything is brought up to date first.
  DEBIAN_FRONTEND=noninteractive apt-get -y -o Dpkg::Options::=--force-confold full-upgrade </dev/null &&
    apt-get -y install git nodejs-lts curl </dev/null || fail "Installing Git and Node.js failed; the message is above."

  echo
  if [[ -d $home/.git ]]; then
    say "Updating VB Harness."
    git -C "$home" pull --ff-only || fail "The update failed; the message is above. Your chats and settings are untouched."
  else
    [[ ! -e $home ]] || fail "There is already something else in $home. Move it away, then run this again."
    say "Getting VB Harness."
    git clone --depth 1 "$repo" "$home" || fail "The download failed; the message is above."
  fi

  printf '#!%s/bin/bash\nexec bash "$HOME/vb-harness/phone/vbh.sh" "$@"\n' "$PREFIX" >"$PREFIX/bin/vbh"
  chmod 700 "$PREFIX/bin/vbh"
  # The Termux:Widget app shows what is in this folder as buttons for the home screen.
  mkdir -p "$HOME/.shortcuts" && cp "$PREFIX/bin/vbh" "$HOME/.shortcuts/VB Harness" && chmod 700 "$HOME/.shortcuts" "$HOME/.shortcuts/VB Harness"

  echo
  bash "$home/phone/vbh.sh" model || true
  echo
  say "Ready. Type  vbh  and press Enter to start."
}
main "$@"
