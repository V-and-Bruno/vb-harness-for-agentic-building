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

  local log="$HOME/.vbh-setup.log"

  say() { printf '  %s\n' "$@"; }
  fail() { echo; say "$@"; exit 1; }
  # Runs a step quietly, with a dot now and then; what it printed is shown only when it fails.
  quietly() {
    local pid
    "$@" >>"$log" 2>&1 </dev/null &
    pid=$!
    # Waits with bash alone: while Termux updates itself, its programs, even sleep, may not start for a moment.
    exec 9<> <(:)
    printf '  '
    while kill -0 "$pid" 2>/dev/null; do printf '.'; read -r -t 3 -u 9 _; done
    exec 9>&-
    echo
    wait "$pid" && return 0
    echo; tail -n 15 "$log"
    return 1
  }
  # Termux's main server first: "pkg" tries every mirror in the world before it starts.
  lists() { apt-get update || pkg update -y; }
  # A new package next to old ones often does not start in Termux, so everything is brought up to date first.
  packages() { DEBIAN_FRONTEND=noninteractive apt-get -y -o Dpkg::Options::=--force-confold full-upgrade && apt-get -y install git nodejs-lts curl; }

  echo; say "VB Harness for Android" "======================"; echo
  [[ ${PREFIX:-} == *com.termux* ]] || fail "This script is for Termux on Android. On a computer, see the README."
  : >"$log"

  say "1 of 3  Updating Termux and installing Git and Node.js. This takes a few minutes."
  quietly lists || fail "Termux could not reach its package server. Check the internet connection and run this again."
  quietly packages || fail "Installing Git and Node.js failed; the end of the log is above. All of it is in $log"

  if [[ -d $home/.git ]]; then
    say "2 of 3  Updating VB Harness"
    quietly git -C "$home" pull --ff-only || fail "The update failed; the reason is above. Your chats and settings are untouched."
  else
    [[ ! -e $home ]] || fail "There is already something else in $home. Move it away, then run this again."
    say "2 of 3  Getting VB Harness"
    quietly git clone --depth 1 "$repo" "$home" || fail "The download failed; the reason is above."
  fi

  printf '#!%s/bin/bash\nexec bash "$HOME/vb-harness/phone/vbh.sh" "$@"\n' "$PREFIX" >"$PREFIX/bin/vbh"
  chmod 700 "$PREFIX/bin/vbh"
  # The Termux:Widget app shows what is in this folder as buttons for the home screen.
  mkdir -p "$HOME/.shortcuts" && cp "$PREFIX/bin/vbh" "$HOME/.shortcuts/VB Harness" && chmod 700 "$HOME/.shortcuts" "$HOME/.shortcuts/VB Harness"

  say "3 of 3  Looking for your model"
  if bash "$home/phone/vbh.sh" model; then
    echo; say "Ready. Type  vbh  and press Enter."; echo
  else
    echo; say "VB Harness is installed. Once the model is in place, type  vbh  and press Enter."; echo
  fi
}
main "$@"
