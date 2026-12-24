#!/data/data/com.termux/files/usr/bin/bash
# SPDX-License-Identifier: LicenseRef-MITNC-1.0
# Copyright 2026 V and Bruno LLC
#
# Starts VB Harness on an Android phone, together with its model (see setup.sh).
#   vbh                 start the model, if none is running, and open the app; Ctrl+C stops both
#   vbh model [FILE]    choose the model file (.gguf) to start
#   vbh update          get the newest version
#   vbh ANYTHING ELSE   a harness command, such as: vbh doctor
#
# VBH_CONTEXT (16384) and VBH_THREADS (the phone's fast cores) change how the model is started.

set -u
cd "$(dirname "${BASH_SOURCE[0]}")/.." || exit 1
choice="$HOME/.vbh-model"
log="$HOME/.vbh-model.log"
server=""

say() { printf '  %s\n' "$@"; }

# Whether something that answers like a model server is on one of the addresses the app looks at.
running() {
  local url
  for url in http://127.0.0.1:8080/v1/models http://127.0.0.1:11434/api/version http://127.0.0.1:1234/v1/models; do
    curl -fs -m 2 -o /dev/null "$url" && return 0
  done
  return 1
}

# Model files in Termux and in the phone's downloads. Files that only add pictures to a model are left out.
model_files() {
  find "$HOME" /sdcard/Download /sdcard/Documents /sdcard/models -maxdepth 5 -name '*.gguf' -size +100M \
    -not -iname '*mmproj*' -not -path '*/storage/*' 2>/dev/null | sort -u
}

choose_model() {
  local files=() file number
  if [[ -n ${1:-} ]]; then
    file=$(realpath "$1" 2>/dev/null)
    [[ -r $file && $file == *.gguf ]] || { say "Not a .gguf file that can be read: $1"; return 1; }
  else
    if running; then
      say "A model server is already running on this phone. VB Harness will use it."
      return 0
    fi
    mapfile -t files < <(model_files)
    if ((${#files[@]} == 0)); then
      say "No model file (.gguf) was found." \
        "- In the phone's downloads? Run  termux-setup-storage  and tap Allow, then run  vbh model" \
        "- Somewhere else? Run  vbh model /path/to/the/file.gguf" \
        "- Running in another app? That app must offer it as a server at 127.0.0.1"
      return 1
    fi
    file=${files[0]}
    if ((${#files[@]} > 1)); then
      say "Which model should VB Harness start?"
      for number in "${!files[@]}"; do say "$((number + 1)). ${files[number]##*/}"; done
      # From the terminal itself: the setup script may be reading its own text from standard input.
      read -r -p "  Type a number: " number </dev/tty || return 1
      [[ $number =~ ^[0-9]+$ ]] && ((number >= 1 && number <= ${#files[@]})) || { say "That is not one of the numbers. Nothing was changed."; return 1; }
      file=${files[number - 1]}
    fi
  fi
  printf '%s\n' "$file" >"$choice"
  say "VB Harness will start this model: ${file##*/}"
}

# A phone has slow and fast cores. Waiting for the slow ones makes a model slower, so only the others count.
fast_cores() {
  local all lowest count
  all=$(cat /sys/devices/system/cpu/cpu[0-9]*/cpufreq/cpuinfo_max_freq 2>/dev/null | sort -n)
  lowest=$(head -n 1 <<<"$all")
  count=$(awk -v low="${lowest:-0}" '$1 > low' <<<"$all" | wc -l)
  ((count > 0)) && echo "$count" || echo 4
}

start_model() {
  running && return 0
  [[ -s $choice ]] || choose_model || return 1
  running && return 0
  local file
  file=$(<"$choice")
  [[ -r $file ]] || { say "The model file is gone: $file" "Choose another one with  vbh model"; return 1; }
  if ! command -v llama-server >/dev/null; then
    say "Installing llama.cpp, which runs the model."
    if ! apt-get -y install llama-cpp >"$log" 2>&1 </dev/null; then
      tail -n 10 "$log"
      say "Installing llama.cpp failed; the reason is above. Run the setup again, then try once more."
      return 1
    fi
  fi
  say "Starting ${file##*/}. This can take a minute."
  # Its name in the app: the file's name, in characters every part of the harness accepts.
  local name
  name=$(basename "$file" .gguf | tr -cs 'A-Za-z0-9._\n-' '-' | sed 's/-*$//')
  llama-server -m "$file" -a "$name" --host 127.0.0.1 --port 8080 -c "${VBH_CONTEXT:-16384}" -np 1 -t "${VBH_THREADS:-$(fast_cores)}" --jinja >"$log" 2>&1 </dev/null &
  server=$!
  local _
  for _ in {1..180}; do
    curl -fs -m 2 -o /dev/null http://127.0.0.1:8080/health && return 0
    kill -0 "$server" 2>/dev/null || break
    sleep 1
  done
  say "The model did not start. The last lines of $log:"
  tail -n 5 "$log"
  say "If the phone ran out of memory, close other apps or choose a smaller model."
  return 1
}

stop() {
  [[ -z $server ]] || kill "$server" 2>/dev/null
  command -v termux-wake-unlock >/dev/null && termux-wake-unlock
}

case ${1:-} in
  "")
    trap stop EXIT
    trap ':' INT # Ctrl+C ends the app; this script then stops the model
    # Keeps Android from putting Termux to sleep while a build runs.
    command -v termux-wake-lock >/dev/null && termux-wake-lock
    start_model || say "The app opens without a model. You can connect one in Settings, Models."
    node src/cli/main.ts ui --open
    ;;
  model) choose_model "${2:-}" ;;
  update) git pull --ff-only ;;
  *) node src/cli/main.ts "$@" ;;
esac
