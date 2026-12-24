// SPDX-License-Identifier: LicenseRef-MITNC-1.0
// Copyright 2026 V and Bruno LLC

// Colours for code, in the diff, the editor and replies. It marks words and never changes them: the result is text in
// spans, whatever the code says (I15).

const words = (text) => new Set(text.split(" "));
const JS = words("as async await break case catch class const continue default delete do else enum export extends false finally for from function get if implements import in instanceof interface let new null of return set static super switch this throw true try type typeof undefined var void while with yield");
const LANGS = {
  js: { words: JS, slash: true, tags: true }, css: { words: words("important"), slash: true, css: true }, html: { words: words(""), tags: true },
  json: { words: words("true false null") }, md: null,
  py: { words: words("False None True and as assert async await break class continue def del elif else except finally for from global if import in is lambda nonlocal not or pass raise return self try while with yield"), hash: true },
  rb: { words: words("begin break case class def do else elsif end ensure false for if in module next nil not or raise require rescue return self then true unless until when while yield"), hash: true },
  sh: { words: words("case do done elif else esac exit export fi for function if in local return set then while"), hash: true }, yml: { words: words("true false null"), hash: true },
  c: { words: words("abstract as auto bool boolean break case catch char class const continue default defer do double dyn else enum extends extern false final float fn for func go if impl implements import in int interface let long loop match mod mut namespace new nil null override package private protected pub public range return self static string struct super switch this throw trait true try type unsafe use using var void where while"), slash: true },
};
const FILES = {
  js: "js jsx ts tsx mjs cjs mts cts astro vue svelte javascript typescript", css: "css scss less", html: "html htm xml svg", json: "json jsonc", md: "md mdx markdown txt", py: "py python", rb: "rb ruby gemspec rake", sh: "sh bash zsh ps1 powershell shell dockerfile",
  yml: "yml yaml toml ini env", c: "c h cc cpp hpp cs go rs java kt kts php dart scala zig rust",
};
const BY_NAME = new Map(Object.entries(FILES).flatMap(([lang, names]) => names.split(" ").map((n) => [n, LANGS[lang]])));
const MAX = 200_000;

/** @returns how to colour a file name or the name after ``` */
export const langOf = (name) => BY_NAME.get(String(name).toLowerCase().split(/[./\\]/).at(-1)) ?? null;

const rules = new Map();
function ruleOf(lang) {
  let re = rules.get(lang);
  if (re === undefined) {
    const parts = [lang.slash ? "(?<com>\\/\\*[\\s\\S]*?(?:\\*\\/|$)|(?<![:\\w])\\/\\/[^\\n]*|<!--[\\s\\S]*?(?:-->|$))" : lang.hash ? "(?<com>(?<![\\w&$])#[^\\n]*)" : "(?<com><!--[\\s\\S]*?(?:-->|$))",
      "(?<str>\"(?:[^\"\\\\\\n]|\\\\.)*\"|'(?:[^'\\\\\\n]|\\\\.)*'|`(?:[^`\\\\]|\\\\[\\s\\S])*`)", lang.css ? "(?<key>[\\w-]+(?=\\s*:[^:]))|(?<num>#[0-9a-fA-F]{3,8}\\b|(?<![\\w-])-?\\d[\\d.]*(?:[a-z]+|%)?)" : "(?<num>(?<![\\w.])\\d[\\w.]*)"];
    if (lang.tags) parts.push("(?<tag>(?<![\\w)\\]])<\\/?[A-Za-z][\\w.:-]*|\\/?>(?=\\s*(?:$|<)))");
    parts.push("(?<word>[A-Za-z_$][\\w$]*)");
    re = new RegExp(parts.join("|"), "gm");
    rules.set(lang, re);
  }
  return re;
}

function span(kind, text) {
  const node = document.createElement("span");
  node.className = `s-${kind}`;
  node.textContent = text;
  return node;
}

/** @returns text as a fragment with coloured spans; plain text for an unknown language or a very long file */
export function highlight(text, lang) {
  const out = document.createDocumentFragment();
  if (!lang || text.length > MAX) {
    out.append(text);
    return out;
  }
  let last = 0;
  for (const m of text.matchAll(ruleOf(lang))) {
    const { com, str, key, num, tag, word } = m.groups;
    const kind = com ? "com" : str ? (/^\s*:/.test(text.slice(m.index + str.length, m.index + str.length + 4)) && !lang.tags ? "key" : "str") : key ? "key" : num ? "num" : tag ? "tag" :
      word && lang.words.has(word) ? "kw" : word && text[m.index + word.length] === "(" ? "fn" : null;
    if (kind === null) continue;
    if (m.index > last) out.append(text.slice(last, m.index));
    out.append(span(kind, m[0]));
    last = m.index + m[0].length;
  }
  out.append(text.slice(last));
  return out;
}
