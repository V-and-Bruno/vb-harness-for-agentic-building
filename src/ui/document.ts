// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

import * as fs from "node:fs";
import { ParseError, messageOf } from "../errors.ts";
import { type Json, isObject } from "../parse.ts";
// @ts-expect-error the page's own reader, in plain JavaScript: the same file means the same words in Chat and in Agent
import { readDocument } from "./public/js/files.js";

const MAX_BYTES = 30 * 1024 * 1024;
const PICTURE = /\.(?:png|jpe?g|gif|webp|bmp|tiff?|heic|svg)$/i;

/** @returns the words of a document, a table or a text file. @throws ParseError with a message for the user */
export async function textOfFile(path: string, name: string): Promise<string> {
  if (PICTURE.test(name)) throw new ParseError(`${name} is a picture: it cannot be read here`);
  if (fs.statSync(path).size > MAX_BYTES) throw new ParseError(`${name} is larger than 30 MB`);
  let read: unknown;
  try {
    read = await readDocument(new File([fs.readFileSync(path)], name), false);
  } catch (error) {
    throw new ParseError(messageOf(error).replace(/\.$/, ""));
  }
  if (!isObject(read)) throw new ParseError(`${name} could not be read`);
  const text = Array.isArray(read["sheets"]) ? read["sheets"].filter(isObject).map(sheet).join("\n\n") : String(read["text"] ?? "").replace(/\r\n?/g, "\n").trim();
  if (text === "") throw new ParseError(`${name} holds only pictures of its pages, or nothing: it cannot be read here`);
  return text;
}

function sheet(s: Json): string {
  const rows = Array.isArray(s["rows"]) ? s["rows"].filter(Array.isArray) : [];
  return `Sheet ${String(s["name"] ?? "")}:\n${rows.map((r) => r.map((c: unknown) => String(c ?? "").replace(/\s+/g, " ")).join(" | ")).join("\n")}`;
}
