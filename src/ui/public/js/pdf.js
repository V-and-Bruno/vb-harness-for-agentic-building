// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

// Reads the words of a PDF in the browser: its objects, its pages in order, and what their fonts say each code means.
// Nothing in the file is run. Pictures are handed over as they are stored, for the caller to draw.

const MAX_INFLATED = 24 * 1024 * 1024;
const MAX_OBJECTS = 60_000;
const MAX_DEPTH = 6;
/** A gap this wide, in parts of the letter size, is a space; and a move down this far is a new line. */
const [SPACE_GAP, LINE_GAP] = [0.17, 0.35];

const latin1 = (bytes) => {
  let out = "";
  for (let i = 0; i < bytes.length; i += 8192) out += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return out;
};

/** Unpack bytes with the browser's own unpacker. @throws Error when they are damaged or too large */
export async function inflate(bytes, format, max = MAX_INFLATED) {
  if (typeof DecompressionStream === "undefined") throw new Error("This browser cannot unpack files.");
  const stream = new DecompressionStream(format);
  const writer = stream.writable.getWriter();
  // A damaged end is reported by the reader below; what was read before it still counts.
  writer.write(bytes).catch(() => {});
  writer.close().catch(() => {});
  const [chunks, reader] = [[], stream.readable.getReader()];
  let total = 0;
  for (;;) {
    let step;
    try {
      step = await reader.read();
    } catch (error) {
      if (total === 0 || format !== "deflate") throw error;
      break;
    }
    if (step.done) break;
    chunks.push(step.value);
    total += step.value.byteLength;
    if (total > max) throw new Error("The file is too large when unpacked.");
  }
  const out = new Uint8Array(total);
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.byteLength;
  }
  return out;
}

function fromAscii85(text) {
  const out = [];
  let group = [];
  const flush = (missing) => {
    const n = [...group, ...Array(missing).fill(84)].reduce((sum, d) => sum * 85 + d, 0);
    out.push(...[24, 16, 8, 0].slice(0, 4 - missing).map((by) => Math.floor(n / 2 ** by) % 256));
    group = [];
  };
  for (const c of text.replace(/^\s*<~/, "").split("~")[0]) {
    const d = c.charCodeAt(0) - 33;
    if (c === "z" && group.length === 0) out.push(0, 0, 0, 0);
    else if (d >= 0 && d < 85 && group.push(d) === 5) flush(0);
  }
  if (group.length > 1) flush(5 - group.length);
  return Uint8Array.from(out);
}

/** Undo the way each row of a picture or table is written as the difference to its neighbours. */
function unfilterRows(bytes, row, step) {
  const rows = Math.floor(bytes.length / (row + 1));
  const out = new Uint8Array(rows * row);
  for (let y = 0; y < rows; y += 1) {
    const kind = bytes[y * (row + 1)];
    for (let x = 0; x < row; x += 1) {
      const [to, given] = [y * row + x, bytes[y * (row + 1) + 1 + x]];
      const [left, up, both] = [x >= step ? out[to - step] : 0, y > 0 ? out[to - row] : 0, x >= step && y > 0 ? out[to - row - step] : 0];
      const guess = left + up - both;
      const [a, b, c] = [Math.abs(guess - left), Math.abs(guess - up), Math.abs(guess - both)];
      out[to] = given + [0, left, up, (left + up) >> 1, a <= b && a <= c ? left : b <= c ? up : both][kind] || 0;
    }
  }
  return out;
}

class Name { constructor(text) { this.text = text; } }
class Ref { constructor(num) { this.num = num; } }
class Op { constructor(text) { this.text = text; } }

const ESCAPES = { n: "\n", r: "\r", t: "\t", b: "\b", f: "\f" };
const [BLANK, DELIMITER] = [/[\s\0]/, /[()<>[\]{}/%\s\0]/];

/** Takes PDF values out of text, one after the other. */
class Reader {
  constructor(text, at = 0) {
    this.text = text;
    this.at = at;
  }

  #skip() {
    for (; this.at < this.text.length; this.at += 1) {
      const c = this.text[this.at];
      if (c === "%") while (this.at < this.text.length && !/[\r\n]/.test(this.text[this.at])) this.at += 1;
      else if (!BLANK.test(c)) return;
    }
  }

  /** @returns a value, an Op for a word that is none, or undefined at the end */
  next(depth = 0) {
    this.#skip();
    const { text } = this;
    const c = text[this.at];
    if (c === undefined) return undefined;
    if (depth > 40) throw new Error("The PDF is nested too deeply.");
    if (c === "(") return this.#string();
    if (c === "/") {
      const from = this.at += 1;
      this.#word();
      return new Name(text.slice(from, this.at).replace(/#([0-9a-fA-F]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16))));
    }
    if (c === "<" && text[this.at + 1] === "<") return this.#dict(depth);
    if (c === "<") {
      const end = text.indexOf(">", this.at);
      const hex = text.slice(this.at + 1, end < 0 ? text.length : end).replace(/[^0-9a-fA-F]/g, "");
      this.at = end < 0 ? text.length : end + 1;
      return hex.replace(/..?/g, (h) => String.fromCharCode(parseInt(h.padEnd(2, "0"), 16)));
    }
    if (c === "[") {
      this.at += 1;
      const list = [];
      for (;;) {
        const v = this.next(depth + 1);
        if (v === undefined || (v instanceof Op && v.text === "]")) return list;
        // "12 0 R" is three words, and one value.
        if (v instanceof Op && v.text === "R" && list.length > 1) list.splice(-2, 2, new Ref(list.at(-2)));
        else list.push(v instanceof Op ? wordOf(v) : v);
      }
    }
    if (c === "]" || c === "{" || c === "}" || c === ")" || c === ">") {
      this.at += c === ">" && text[this.at + 1] === ">" ? 2 : 1;
      return new Op(c === ">" ? ">>" : c);
    }
    const from = this.at;
    this.#word();
    const word = text.slice(from, this.at);
    return /^[+-]?(?:\d+\.?\d*|\.\d+)$/.test(word) ? Number(word) : new Op(word);
  }

  #word() { while (this.at < this.text.length && !DELIMITER.test(this.text[this.at])) this.at += 1; }

  #dict(depth) {
    this.at += 2;
    const [out, waiting] = [new Map(), []];
    let key = null;
    const put = () => {
      if (key !== null) out.set(key, waiting.at(-1));
      waiting.length = 0;
    };
    for (;;) {
      const v = this.next(depth + 1);
      if (v === undefined || (v instanceof Op && v.text === ">>")) {
        put();
        return out;
      }
      if (v instanceof Name && (key === null || waiting.length > 0)) {
        put();
        key = v.text;
      } else if (v instanceof Op && v.text === "R" && waiting.length > 1) waiting.splice(-2, 2, new Ref(waiting.at(-2)));
      else waiting.push(v instanceof Op ? wordOf(v) : v);
    }
  }

  #string() {
    let [out, open] = ["", 1];
    for (this.at += 1; this.at < this.text.length; this.at += 1) {
      const c = this.text[this.at];
      if (c === "\\") {
        const octal = /^[0-7]{1,3}/.exec(this.text.slice(this.at + 1, this.at + 4))?.[0];
        const e = this.text[this.at + 1] ?? "";
        this.at += octal?.length ?? 1;
        if (octal) out += String.fromCharCode(parseInt(octal, 8) & 255);
        else if (e === "\r" || e === "\n") this.at += e === "\r" && this.text[this.at + 1] === "\n" ? 1 : 0;
        else out += ESCAPES[e] ?? e;
        continue;
      }
      if (c === "(") open += 1;
      else if (c === ")" && (open -= 1) === 0) {
        this.at += 1;
        break;
      }
      out += c;
    }
    return out;
  }
}

const wordOf = (op) => ({ true: true, false: false })[op.text] ?? null;

/** The objects of a file, also those packed together in streams. */
class Pdf {
  #bytes;
  #objects = new Map();

  static async open(bytes) {
    const pdf = new Pdf();
    pdf.#bytes = bytes;
    const text = latin1(bytes);
    const find = /(?<!\d)(\d{1,10})\s+\d{1,5}\s+obj\b/g;
    for (let m; (m = find.exec(text)) !== null && pdf.#objects.size < MAX_OBJECTS;) {
      const reader = new Reader(text, find.lastIndex);
      const value = reader.next();
      const data = /^\s*stream\r?\n?/.exec(text.slice(reader.at, reader.at + 40));
      const entry = { value: value instanceof Op ? null : value, from: 0, to: 0 };
      find.lastIndex = Math.max(reader.at, find.lastIndex);
      if (value instanceof Map && data !== null) {
        entry.from = reader.at + data[0].length;
        const length = value.get("Length");
        const told = typeof length === "number" && /^\s*endstream/.test(text.slice(entry.from + length, entry.from + length + 20)) ? entry.from + length : -1;
        const end = told >= 0 ? told : text.indexOf("endstream", entry.from);
        entry.to = end < 0 ? text.length : end;
        find.lastIndex = entry.to;
      }
      pdf.#objects.set(Number(m[1]), entry);
    }
    for (const { value, from, to } of [...pdf.#objects.values()]) {
      if (!(value instanceof Map) || nameOf(value.get("Type")) !== "ObjStm") continue;
      const packed = await pdf.#unpack(value, from, to);
      if (packed === null) continue;
      const inside = latin1(packed);
      const [index, first] = [new Reader(inside), pdf.get(value.get("First"))];
      for (let n = pdf.get(value.get("N")); n > 0 && pdf.#objects.size < MAX_OBJECTS; n -= 1) {
        const [num, at] = [index.next(), index.next()];
        if (typeof num !== "number" || typeof at !== "number") break;
        const inner = new Reader(inside, first + at).next();
        if (!pdf.#objects.has(num)) pdf.#objects.set(num, { value: inner instanceof Op ? wordOf(inner) : inner, from: 0, to: 0 });
      }
    }
    return pdf;
  }

  get entries() { return [...this.#objects]; }

  /** @returns a value, with a reference to another object followed */
  get(value) {
    for (let i = 0; value instanceof Ref && i < 10; i += 1) value = this.#objects.get(value.num)?.value;
    return value instanceof Ref ? undefined : value;
  }
  dict(value) {
    const v = this.get(value);
    return v instanceof Map ? v : new Map();
  }
  list(value) {
    const v = this.get(value);
    return Array.isArray(v) ? v : v === undefined || v === null ? [] : [v];
  }

  /** @returns an object's data unpacked, or null when it is packed in a way not known here */
  async data(ref) {
    const entry = ref instanceof Ref ? this.#objects.get(ref.num) : null;
    return entry && entry.value instanceof Map ? this.#unpack(entry.value, entry.from, entry.to) : null;
  }
  raw(num) {
    const { from, to } = this.#objects.get(num);
    return this.#bytes.subarray(from, to);
  }

  async #unpack(dict, from, to) {
    let bytes = this.#bytes.subarray(from, to);
    const options = this.list(dict.get("DecodeParms"));
    for (const [i, f] of this.list(dict.get("Filter")).entries()) {
      const filter = nameOf(this.get(f));
      if (filter === "ASCII85Decode") bytes = fromAscii85(latin1(bytes));
      else if (filter === "ASCIIHexDecode") bytes = Uint8Array.from(latin1(bytes).split(">")[0].replace(/[^0-9a-fA-F]/g, "").match(/..?/g) ?? [], (h) => parseInt(h.padEnd(2, "0"), 16));
      else if (filter === "FlateDecode") {
        try {
          bytes = await inflate(bytes, "deflate");
        } catch {
          return null;
        }
        const how = this.dict(options[i]);
        const [kind, colors, bits, columns] = [["Predictor", 1], ["Colors", 1], ["BitsPerComponent", 8], ["Columns", 1]].map(([k, usual]) => this.get(how.get(k)) ?? usual);
        if (kind >= 10) bytes = unfilterRows(bytes, Math.ceil((colors * bits * columns) / 8), Math.max(1, Math.ceil((colors * bits) / 8)));
        else if (kind > 1) return null;
      } else return null;
    }
    return bytes;
  }
}

const nameOf = (v) => (v instanceof Name ? v.text : null);

/** What the codes above 127 mean in most old fonts. */
const WINDOWS = "€\u0081‚ƒ„…†‡ˆ‰Š‹Œ\u008dŽ\u008f\u0090‘’“”•–—˜™š›œ\u009džŸ";
const plain = (code) => (code >= 128 && code < 160 ? WINDOWS[code - 128] : String.fromCharCode(code));
const LIGATURES = { fi: "fi", fl: "fl", ff: "ff", ffi: "ffi", ffl: "ffl", quoteright: "’", quoteleft: "‘", quotedblleft: "“", quotedblright: "”", endash: "–", emdash: "—", bullet: "•", hyphen: "-", space: " ", Euro: "€", ellipsis: "…" };
const utf16 = (s) => {
  let out = "";
  for (let i = 0; i + 1 < s.length; i += 2) out += String.fromCharCode((s.charCodeAt(i) << 8) | s.charCodeAt(i + 1));
  return out;
};
const codeOf = (s) => [...s].reduce((n, c) => n * 256 + c.charCodeAt(0), 0);

/** Reads a font's own table of what its codes mean. */
function meanings(text) {
  const [out, reader] = [new Map(), new Reader(text)];
  let waiting = [];
  for (let v; (v = reader.next()) !== undefined;) {
    if (!(v instanceof Op)) {
      waiting.push(v);
      continue;
    }
    if (v.text === "endbfchar") for (let i = 0; i + 1 < waiting.length; i += 2) out.set(codeOf(String(waiting[i])), utf16(String(waiting[i + 1])));
    if (v.text === "endbfrange") {
      for (let i = 0; i + 2 < waiting.length; i += 3) {
        const [from, to, first] = [codeOf(String(waiting[i])), codeOf(String(waiting[i + 1])), waiting[i + 2]];
        for (let c = from; c <= Math.min(to, from + 65535); c += 1) {
          if (Array.isArray(first)) out.set(c, utf16(String(first[c - from] ?? "")));
          else {
            const start = utf16(String(first));
            out.set(c, start.slice(0, -1) + String.fromCharCode(start.charCodeAt(start.length - 1) + c - from));
          }
        }
      }
    }
    waiting = [];
  }
  return out;
}

async function fontOf(pdf, ref) {
  const font = pdf.dict(ref);
  const wide = nameOf(pdf.get(font.get("Subtype"))) === "Type0";
  const table = await pdf.data(font.get("ToUnicode"));
  const map = table === null ? new Map() : meanings(latin1(table));
  const widths = new Map();
  let usual = 500;
  if (wide) {
    const inner = pdf.dict(pdf.list(font.get("DescendantFonts"))[0]);
    usual = pdf.get(inner.get("DW")) ?? 1000;
    const w = pdf.list(inner.get("W")).map((v) => pdf.get(v));
    for (let i = 0; i + 1 < w.length;) {
      if (Array.isArray(w[i + 1])) {
        w[i + 1].forEach((n, k) => widths.set(w[i] + k, pdf.get(n)));
        i += 2;
      } else {
        for (let c = w[i]; c <= Math.min(w[i + 1], w[i] + 65535); c += 1) widths.set(c, w[i + 2]);
        i += 3;
      }
    }
  } else {
    const first = pdf.get(font.get("FirstChar")) ?? 0;
    pdf.list(font.get("Widths")).forEach((n, k) => widths.set(first + k, pdf.get(n)));
    let code = 0;
    for (const d of pdf.list(pdf.dict(font.get("Encoding")).get("Differences"))) {
      if (typeof d === "number") code = d;
      else {
        const name = nameOf(d) ?? "";
        const said = LIGATURES[name] ?? (name.length === 1 ? name : /^uni([0-9A-F]{4})$/.test(name) ? String.fromCharCode(parseInt(name.slice(3), 16)) : null);
        if (said !== null && !map.has(code)) map.set(code, said);
        code += 1;
      }
    }
  }
  return { wide, map, widthOf: (code) => (widths.get(code) ?? usual) / 1000 };
}

/** @type {(m: number[], n: number[]) => number[]} */
const times = ([a, b, c, d, e, f], [A, B, C, D, E, F]) => [a * A + b * C, a * B + b * D, c * A + d * C, c * B + d * D, e * A + f * C + E, e * B + f * D + F];
const SAME = [1, 0, 0, 1, 0, 0];

/** Follows a page's drawing, and writes down the words where they are drawn. */
class Page {
  text = "";
  /** codes whose meaning the file does not say */
  unknown = 0;
  #pdf;
  #fonts = new Map();
  #end = null; // where the last word ended, and its size

  constructor(pdf) {
    this.#pdf = pdf;
  }

  async draw(content, resources, outer = SAME, depth = 0) {
    const pdf = this.#pdf;
    const reader = new Reader(content);
    let [args, all, state] = [[], outer, { font: null, size: 1, chars: 0, words: 0, lead: 0 }];
    let [line, at] = [SAME, SAME];
    /** @type {[number[], any][]} */
    const saved = [];
    const move = (x, y) => { at = line = times([1, 0, 0, 1, x, y], line); };
    const show = (s) => { at = this.#show(String(s), state, at, all); };
    for (let v; (v = reader.next()) !== undefined;) {
      if (!(v instanceof Op)) {
        args.push(v);
        continue;
      }
      const n = args.map((a) => (typeof a === "number" ? a : 0));
      switch (v.text) {
        case "q": saved.push([all, { ...state }]); break;
        case "Q": if (saved.length > 0) [all, state] = saved.pop(); break;
        case "cm": if (n.length === 6) all = times(n, all); break;
        case "BT": line = at = SAME; break;
        case "Tf": state = { ...state, font: await this.#font(resources, nameOf(args[0])), size: n[1] ?? 1 }; break;
        case "Tc": state = { ...state, chars: n[0] ?? 0 }; break;
        case "Tw": state = { ...state, words: n[0] ?? 0 }; break;
        case "TL": state = { ...state, lead: n[0] ?? 0 }; break;
        case "TD": state = { ...state, lead: -(n[1] ?? 0) }; move(n[0] ?? 0, n[1] ?? 0); break;
        case "Td": move(n[0] ?? 0, n[1] ?? 0); break;
        case "Tm": if (n.length === 6) at = line = n; break;
        case "T*": move(0, -state.lead); break;
        case "'": case "\"": move(0, -state.lead); show(args.at(-1) ?? ""); break;
        case "Tj": show(args[0] ?? ""); break;
        case "TJ":
          for (const part of Array.isArray(args[0]) ? args[0] : []) {
            if (typeof part === "number") at = times([1, 0, 0, 1, (-part / 1000) * state.size, 0], at);
            else show(part ?? "");
          }
          break;
        case "BI": reader.at = Math.max(reader.at, reader.text.indexOf("EI", reader.at)); break;
        case "Do": {
          const ref = pdf.dict(resources.get("XObject")).get(nameOf(args[0]));
          const form = pdf.dict(ref);
          const data = depth < MAX_DEPTH && nameOf(pdf.get(form.get("Subtype"))) === "Form" ? await pdf.data(ref) : null;
          if (data !== null) {
            const own = pdf.list(form.get("Matrix")).map((x) => pdf.get(x));
            await this.draw(latin1(data), form.has("Resources") ? pdf.dict(form.get("Resources")) : resources, own.length === 6 ? times(own, all) : all, depth + 1);
          }
          break;
        }
        default:
      }
      args = [];
    }
  }

  async #font(resources, name) {
    const ref = this.#pdf.dict(resources.get("Font")).get(name);
    if (ref === undefined) return null;
    const key = ref instanceof Ref ? ref.num : ref;
    if (!this.#fonts.has(key)) this.#fonts.set(key, await fontOf(this.#pdf, ref));
    return this.#fonts.get(key);
  }

  #show(codes, { font, size, chars, words }, at, all) {
    const step = font?.wide ? 2 : 1;
    let said = "";
    let width = 0;
    for (let i = 0; i + step <= codes.length; i += step) {
      const code = codeOf(codes.slice(i, i + step));
      const known = font?.map.get(code);
      if (known === undefined && font?.wide) this.unknown += 1;
      const letter = known ?? (font?.wide ? "" : plain(code));
      said += letter;
      width += (font?.widthOf(code) ?? 0.5) * size + chars + (step === 1 && code === 32 ? words : 0);
    }
    const after = times([1, 0, 0, 1, width, 0], at);
    const [from, to] = [times(at, all), times(after, all)];
    const high = Math.hypot(from[2], from[3]) * size || 1;
    if (said !== "" && this.#end !== null) {
      // Measured along the line of writing, so turned text reads on as well.
      const [dx, dy, len] = [from[4] - this.#end.x, from[5] - this.#end.y, Math.hypot(from[0], from[1]) || 1];
      const [along, down] = [(dx * from[0] + dy * from[1]) / len, Math.abs(dx * from[1] - dy * from[0]) / len];
      const tall = Math.max(high, this.#end.high);
      if (down > LINE_GAP * tall) this.text += down > 1.9 * tall ? "\n\n" : "\n";
      else if ((along > SPACE_GAP * high || along < -tall) && !/\s$/.test(this.text) && !/^\s/.test(said)) this.text += " ";
    }
    this.text += said;
    if (said !== "") this.#end = { x: to[4], y: to[5], high };
    return after;
  }
}

/** @returns the pages in reading order, each with what it takes over from the ones around it */
function pagesOf(pdf) {
  const out = [];
  const seen = new Set();
  const walk = (ref, above) => {
    const node = pdf.dict(ref);
    if (seen.has(node) || out.length > 5000) return;
    seen.add(node);
    const resources = node.has("Resources") ? pdf.dict(node.get("Resources")) : above;
    if (node.has("Kids")) for (const kid of pdf.list(node.get("Kids"))) walk(kid, resources);
    else if (nameOf(pdf.get(node.get("Type"))) === "Page") out.push({ node, resources });
  };
  const roots = pdf.entries.filter(([, e]) => e.value instanceof Map && nameOf(e.value.get("Type")) === "Catalog");
  for (const [, e] of roots.toReversed()) {
    if (out.length === 0) walk(e.value.get("Pages"), new Map());
  }
  if (out.length === 0) for (const [num] of pdf.entries) walk(new Ref(num), new Map());
  return out;
}

/** @returns pictures that are stored whole: JPEG files, and plain rows of dots */
function* picturesOf(pdf) {
  // A picture's see-through part is stored as a picture too, and shows nothing by itself.
  const masks = new Set(pdf.entries.flatMap(([, e]) => (e.value instanceof Map ? [e.value.get("SMask"), e.value.get("Mask")] : [])).filter((v) => v instanceof Ref).map((r) => r.num));
  for (const [num, { value }] of pdf.entries) {
    if (!(value instanceof Map) || nameOf(pdf.get(value.get("Subtype"))) !== "Image" || masks.has(num)) continue;
    const [width, height, bits] = ["Width", "Height", "BitsPerComponent"].map((k) => pdf.get(value.get(k)) ?? 0);
    const filter = pdf.list(value.get("Filter")).map((f) => nameOf(pdf.get(f))).join();
    if (width < 80 || height < 80) continue; // a mark or a line, not something to look at
    if (filter === "DCTDecode") yield { jpeg: pdf.raw(num), width, height };
    else if (filter === "FlateDecode" && bits === 8 && width * height <= 4_000_000) yield { dots: () => pdf.data(new Ref(num)), width, height };
  }
}

/**
 * @param max characters to stop after
 * @returns the text, page by page; how many pages there are; and the pictures in it. unread says that the file has words
 * whose letters it does not explain.
 * @throws Error with a message for the user
 */
export async function readPdf(bytes, name, max = 150_000) {
  const head = latin1(bytes.subarray(0, 1024));
  if (!head.includes("%PDF-")) throw new Error(`${name} is not a valid PDF file.`);
  if (/\/Encrypt\s+\d+\s+\d+\s+R/.test(latin1(bytes))) throw new Error(`${name} is protected with a password. Save a copy without it first.`);
  const pdf = await Pdf.open(bytes);
  const pages = pagesOf(pdf);
  let [text, unknown] = ["", 0];
  for (const [i, { node, resources }] of pages.entries()) {
    if (text.length >= max) break;
    const parts = [];
    // One text over several parts: a word may be cut between them.
    const contents = pdf.get(node.get("Contents"));
    for (const ref of Array.isArray(contents) ? contents : [node.get("Contents")]) {
      const data = await pdf.data(ref);
      if (data !== null) parts.push(latin1(data));
    }
    const page = new Page(pdf);
    try {
      await page.draw(parts.join("\n"), resources);
    } catch { /* a damaged page: what was read of it stays */ }
    unknown += page.unknown;
    const words = page.text.replace(/[\0-\x08\x0b-\x1f\x7f-\x9f\ufffd]/g, "").replace(/[ \t\u00a0]+/g, " ").replace(/ ?\n ?/g, "\n").trim();
    if (words !== "") text += `${text === "" ? "" : "\n\n"}${pages.length > 1 ? `[Page ${i + 1}]\n` : ""}${words}`;
  }
  return { pages: Math.max(1, pages.length), text, unread: unknown > text.length, pictures: picturesOf(pdf) };
}
