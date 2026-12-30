// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

import { ParseError } from "../errors.ts";
import * as exec from "../exec.ts";

// The commands Agent may run. Those of the list are written here: a model gives a name and a folder, never code. They
// only look. One about files gets the names of the files it may see on its input and works from the folder itself, so no name
// is ever part of the code, and hidden files and secrets are not there for it.

export interface SafeCommand {
  name: string;
  /** what it is good for */
  description: string;
  /** what it really does */
  action: string;
  /** whether it looks at the files of a folder */
  onFolder: boolean;
  /** PowerShell for Windows, a POSIX shell elsewhere */
  windows: string;
  other: string;
}

const NAMES = "$files=[IO.StreamReader]::new([Console]::OpenStandardInput(),[Text.UTF8Encoding]::new($false)).ReadToEnd() -split '\\n' | Where-Object { $_ }; ";
const ITEMS = `${NAMES}$all=$files | ForEach-Object { $i=Get-Item -LiteralPath $_ -ErrorAction SilentlyContinue; if ($i) { [pscustomobject]@{File=$_;Item=$i} } }; `;

export const SAFE_COMMANDS: readonly SafeCommand[] = [
  { name: "disk_space", description: "How full the drives are.", action: "Lists each drive with its used and free space.", onFolder: false,
    windows: "Get-PSDrive -PSProvider FileSystem | Where-Object { $_.Used } | ForEach-Object { '{0}:  {1:N1} GB used, {2:N1} GB free' -f $_.Name,($_.Used/1GB),($_.Free/1GB) }",
    other: "df -h" },
  { name: "computer_info", description: "The system, its version and its memory.", action: "Reads the system's name, version, memory and running time.", onFolder: false,
    windows: "$o=Get-CimInstance Win32_OperatingSystem; '{0} {1}' -f $o.Caption,$o.Version; '{0:N1} GB memory, {1:N1} GB free' -f ($o.TotalVisibleMemorySize/1MB),($o.FreePhysicalMemory/1MB); 'Running since {0:yyyy-MM-dd HH:mm}' -f $o.LastBootUpTime",
    other: "uname -srm; uptime" },
  { name: "running_programs", description: "What uses the computer's memory now.", action: "Lists the 20 programs that use the most memory.", onFolder: false,
    windows: "Get-Process | Group-Object Name | ForEach-Object { [pscustomobject]@{N=$_.Name;M=($_.Group | Measure-Object WorkingSet64 -Sum).Sum/1MB} } | Sort-Object M -Descending | Select-Object -First 20 | ForEach-Object { '{0,8:N0} MB  {1}' -f $_.M,$_.N }",
    other: "ps -Ao pmem,comm | sort -rn | head -20" },
  { name: "date_time", description: "Today's date and the time.", action: "Reads the computer's clock.", onFolder: false,
    windows: "Get-Date -Format 'yyyy-MM-dd HH:mm, dddd'", other: "date '+%Y-%m-%d %H:%M, %A'" },
  { name: "count_by_type", description: "Which kinds of files a folder holds, and how many.", action: "Counts the files of a folder and the folders in it, by the ending of their names.", onFolder: true,
    windows: `${NAMES}$files | ForEach-Object { $e=[IO.Path]::GetExtension($_).ToLower(); if ($e) { $e } else { '(none)' } } | Group-Object | Sort-Object Count -Descending | Select-Object -First 30 | ForEach-Object { '{0,6}  {1}' -f $_.Count,$_.Name }`,
    other: "while IFS= read -r f; do n=${f##*/}; case $n in *.*) echo \".${n##*.}\";; *) echo '(none)';; esac; done | tr '[:upper:]' '[:lower:]' | sort | uniq -c | sort -rn | head -30" },
  { name: "largest_files", description: "The largest files in a folder.", action: "Lists the 20 largest files of a folder and the folders in it, with their size in bytes.", onFolder: true,
    windows: `${ITEMS}$all | Sort-Object { $_.Item.Length } -Descending | Select-Object -First 20 | ForEach-Object { '{0,14}  {1}' -f $_.Item.Length,$_.File }`,
    other: "while IFS= read -r f; do printf '%14s  %s\\n' \"$(wc -c < \"$f\" | tr -d ' ')\" \"$f\"; done | sort -rn | head -20" },
  { name: "newest_files", description: "The files of a folder that were changed last.", action: "Lists the 20 files of a folder and the folders in it that were changed last, with the time.", onFolder: true,
    windows: `${ITEMS}$all | Sort-Object { $_.Item.LastWriteTime } -Descending | Select-Object -First 20 | ForEach-Object { '{0:yyyy-MM-dd HH:mm}  {1}' -f $_.Item.LastWriteTime,$_.File }`,
    other: "while IFS= read -r f; do printf '%s  %s\\n' \"$(date -r \"$f\" '+%Y-%m-%d %H:%M')\" \"$f\"; done | sort -r | head -20" },
  { name: "duplicate_files", description: "Files in a folder that are there more than once.", action: "Compares the content of files of the same size and lists the ones that are alike. Can take a minute.", onFolder: true,
    windows: `${ITEMS}$n=0; $all | Where-Object { $_.Item.Length -gt 0 } | Group-Object { $_.Item.Length } | Where-Object { $_.Count -gt 1 } | ForEach-Object { $_.Group | Group-Object { (Get-FileHash -LiteralPath $_.Item.FullName).Hash } | Where-Object { $_.Count -gt 1 } | ForEach-Object { $n++; 'Alike, group {0}:' -f $n; $_.Group | ForEach-Object { '  ' + $_.File } } }; if ($n -eq 0) { 'No file is there twice.' }`,
    other: "while IFS= read -r f; do [ -s \"$f\" ] && printf '%s  %s\\n' \"$(cksum < \"$f\")\" \"$f\"; done | sort | awk '{k=$1\" \"$2; $1=\"\"; $2=\"\"; if (k==p) { if (!s) print \"Alike:\\n\" l; print; s=1; any=1 } else s=0; p=k; l=$0} END {if (!any) print \"No file is there twice.\"}'" },
];

const [TIMEOUT_SEC, MAX_OUTPUT] = [90, 40_000];
/** What a command of a model's own is written for. */
export const SHELL = exec.isWindows() ? "PowerShell" : "sh";
export const codeOf = (c: SafeCommand): string => (exec.isWindows() ? c.windows : c.other);

/** @returns what a model is told about the commands. @param withCode also the code itself, for a model with room for it */
export function describeCommands(withCode: boolean): string[] {
  return SAFE_COMMANDS.map((c) => `${c.name}${c.onFolder ? " (needs a folder)" : ""}: ${c.description} ${c.action}${withCode ? ` Code: ${codeOf(c)}` : ""}`);
}

/**
 * Run one command of the list.
 * @param on for a command about files: the folder it works from and the names of the files it may see
 * @throws ParseError
 */
export async function runSafe(name: string, on: { cwd: string; files: readonly string[] }, env: exec.Env, signal?: AbortSignal): Promise<string> {
  const command = SAFE_COMMANDS.find((c) => c.name === name);
  if (command === undefined) throw new ParseError(`there is no command ${JSON.stringify(name.slice(0, 40))}: there are ${SAFE_COMMANDS.map((c) => c.name).join(", ")}`);
  const { out, ok } = await shell(codeOf(command), on.cwd, env, command.onFolder ? `${on.files.join("\n")}\n` : "", signal);
  if (!ok && out === "") throw new ParseError(`${name} did not work here`);
  return out === "" ? "(nothing)" : out;
}

/** A command that a model wrote itself: the way out, when no command of the list does. */
export interface OwnCommand { command: string; description: string; action: string; path: string; /** the model said that it takes the risk */ risk: boolean }
export const MAX_OWN = 2000;

// Code that runs other code out of a text: the user could not see what they say yes to.
const HIDES = /(?:^|\s)-e(?:nc?|ncodedc\w*)?\s+[A-Za-z0-9+/=]{16,}|FromBase64String|\bbase64\s+(?:-d|-D|--decode)\b|\b(?:iex|Invoke-Expression|eval)\b|\|\s*(?:sudo\s+)?(?:sh|bash|zsh|dash|python\d?|perl|node|powershell|pwsh|cmd)\b/i;
const STANDS_OUT: readonly (readonly [what: string, sign: RegExp])[] = [
  ["go online", /https?:|ftp:|\\\\\w|\b(?:curl|wget|iwr|irm|Invoke-(?:WebRequest|RestMethod)|Start-BitsTransfer|Net\.\w+|ssh|scp|sftp|rsync|ftp|nc|ncat|telnet|ping|nslookup|dig|Resolve-DnsName|Test-(?:Net)?Connection|git|npm|npx|pip|winget)\b/i],
  ["change or delete files", /\b(?:Remove-\w+|rm|del|erase|rmdir|rd|unlink|Move-Item|mv|move|Copy-Item|cp|copy|Rename-Item|ren|Set-\w+|Add-Content|Out-File|Clear-\w+|New-Item|mkdir|touch|tee|dd(?=\s+\w+=)|chmod|chown|truncate|Format-Volume|reg)\b|\bsed\s+-i|>/i],
  ["reach outside the open folder", /\b[a-z]:[\\/]|\.\.(?:[\\/]|$|\s)|~|\$(?:HOME|env:|\{?env)|%\w+%|(?:^|[\s"'=(])[\\/]\w/i],
  ["start another program", /\b(?:Start-\w+|Invoke-\w+|schtasks|crontab|nohup|sudo|runas)\b/i],
];

/** What a command shows that it may do. A help for the reader and no proof: nothing on the list does not mean that it is harmless. */
export const standsOut = (command: string): string[] => STANDS_OUT.flatMap(([what, sign]) => (sign.test(command) ? [what] : []));

/** @returns the command to put before the user. @throws ParseError when the model left out what the user must know, or did not take the risk */
export function checkOwn(c: OwnCommand): OwnCommand {
  if (c.command.trim() === "" || c.command.length > MAX_OWN) throw new ParseError(`the command must have between 1 and ${MAX_OWN} characters`);
  // What is approved is what is seen: nothing that hides or turns around a part of it.
  if (/[^\P{C}\n\t]/u.test(c.command)) throw new ParseError("the command holds hidden characters");
  if (HIDES.test(c.command)) throw new ParseError("the command runs code that the user cannot read in it. Write out what it does");
  if (c.description.trim() === "" || c.action.trim() === "") throw new ParseError("say what the command is for, and what it does");
  if (!c.risk) throw new ParseError("this command is not from the list, so nobody checked it. Use one of the list if you can. If not, ask again and confirm that you take the risk");
  return { ...c, command: c.command.trim(), description: c.description.trim().slice(0, 300), action: c.action.trim().slice(0, 300) };
}

/** Run a command that a model wrote, after checkOwn and the user's yes. */
export async function runOwn(c: OwnCommand, cwd: string, env: exec.Env, signal?: AbortSignal): Promise<string> {
  const { out, err, ok } = await shell(c.command, cwd, env, "", signal);
  return [out, err !== "" && `Errors:\n${err}`, !ok && "(it ended with an error)"].filter(Boolean).join("\n") || "(it ran and wrote nothing)";
}

async function shell(code: string, cwd: string, env: exec.Env, input: string, signal?: AbortSignal): Promise<{ out: string; err: string; ok: boolean }> {
  const argv = exec.isWindows() ? ["powershell", "-NoProfile", "-NonInteractive", "-Command", `[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false); ${code}`] : ["sh", "-c", code];
  const res = await exec.run(argv, { cwd, env, timeoutSec: TIMEOUT_SEC, maxOutput: MAX_OUTPUT, input, ...(signal === undefined ? {} : { signal }) });
  const clean = (t: string): string => t.replaceAll("\r\n", "\n").trimEnd();
  return { out: clean(res.stdout), err: clean(res.stderr), ok: res.success };
}
