// SPDX-License-Identifier: LicenseRef-MITNC-1.0
// Copyright 2026 V and Bruno LLC

// Files the context map leaves out: binaries, lockfiles, build output, generated and minified files.

const LOCKFILES = new Set(["package-lock.json", "npm-shrinkwrap.json", "yarn.lock", "pnpm-lock.yaml", "bun.lockb", "bun.lock",
  "gemfile.lock", "cargo.lock", "composer.lock", "poetry.lock", "pipfile.lock", "uv.lock", "go.sum", "flake.lock"]);
/** Matched at any depth (packages/foo/node_modules/). */
const GENERATED_DIRS = ["dist/", ".next/", ".nuxt/", ".astro/", ".svelte-kit/", ".turbo/", ".vercel/", "coverage/", "node_modules/",
  "vendor/bundle/", "public/packs/", "public/packs-test/", "public/assets/", "public/vite/", "public/build/", "__generated__/",
  ".git/", ".cache/", ".venv/", "venv/", "__pycache__/", ".pytest_cache/", ".mypy_cache/", ".ruff_cache/", ".bundle/", ".tox/"];
/** Only at the repository root: nested build/ or out/ folders can be real source. */
const ROOT_ONLY_DIRS = ["build/", "out/", "tmp/", "target/", "log/"];
const GENERATED_FILES = [
  /(?:^|\/)db\/schema\.rb$/, /(?:^|\/)db\/structure\.sql$/, /\.generated\.[a-z]+$/, /\.snap$/,
  // Migration tool metadata, written by the tool and not by hand.
  /(?:^|\/)meta\/\d+_snapshot\.json$/, /(?:^|\/)meta\/_journal\.json$/,
];
const MINIFIED = [/\.min\.(?:js|mjs|css)$/, /\.map$/, /-[0-9a-f]{8,}\.(?:js|css)$/];
const BINARY_EXT = new RegExp("\\.(?:png|jpe?g|gif|webp|avif|bmp|ico|icns|pdf|zip|gz|tgz|bz2|xz|7z|rar|jar|wasm|woff2?|ttf|otf|eot|" +
  "mp3|mp4|mov|webm|wav|ogg|psd|ai|sketch|fig|exe|dll|so|dylib|bin|dat|db|sqlite3?)$");
const PROSE_EXT = /\.(?:md|mdx|txt|json|svg)$/i;
const MAX_LINE = 1000;
const MAX_PROSE_LINE = 4000;

/**
 * @param path repository-relative, "/" or "\" separators
 * @returns why a path is left out by its name alone ("binary", "lockfile", ...), or null
 */
export function skipReason(path: string): string | null {
  const lower = path.replaceAll("\\", "/").toLowerCase();
  if (BINARY_EXT.test(lower)) return "binary";
  if (LOCKFILES.has(lower.slice(lower.lastIndexOf("/") + 1))) return "lockfile";
  if (GENERATED_DIRS.some((d) => lower.startsWith(d) || lower.includes(`/${d}`))) return "generated/build output";
  if (ROOT_ONLY_DIRS.some((d) => lower.startsWith(d))) return "generated/build output";
  if (GENERATED_FILES.some((re) => re.test(lower))) return "generated";
  if (MINIFIED.some((re) => re.test(lower))) return "minified";
  return null;
}

/** @returns why a file is left out by its name or content, or null */
export function contentSkipReason(path: string, content: string): string | null {
  const reason = skipReason(path);
  if (reason !== null) return reason;
  if (content.includes("\0")) return "binary";
  const limit = PROSE_EXT.test(path) ? MAX_PROSE_LINE : MAX_LINE;
  return content.split("\n").some((l) => Buffer.byteLength(l) >= limit) ? "minified (very long lines)" : null;
}
