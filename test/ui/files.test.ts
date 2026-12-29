// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

import assert from "node:assert/strict";
import { test } from "node:test";
// @ts-expect-error a module of the page, in plain JavaScript
import { isPicture, readDocument } from "../../src/ui/public/js/files.js";
// @ts-expect-error a module of the page, in plain JavaScript
import { readPdf } from "../../src/ui/public/js/pdf.js";

const packed = async (data: string | Uint8Array, format: "deflate" | "deflate-raw"): Promise<Buffer> => Buffer.from(await new Response(new Blob([data as string]).stream().pipeThrough(new CompressionStream(format))).arrayBuffer());
const read = (name: string, content: string | Uint8Array): Promise<any> => readDocument(new File([content as string], name));

async function zip(files: Record<string, string>): Promise<Uint8Array> {
  const [parts, index]: Buffer[][] = [[], []];
  let at = 0;
  for (const [name, text] of Object.entries(files)) {
    const [path, raw] = [Buffer.from(name), Buffer.from(text)];
    const data = await packed(raw, "deflate-raw");
    const about = Buffer.alloc(26);
    about.writeUInt16LE(20, 0);
    about.writeUInt16LE(8, 4);
    about.writeUInt32LE(data.length, 14);
    about.writeUInt32LE(raw.length, 18);
    about.writeUInt16LE(path.length, 22);
    parts!.push(Buffer.from("PK\x03\x04"), about, path, data);
    const end = Buffer.alloc(14);
    end.writeUInt32LE(at, 10);
    index!.push(Buffer.from("PK\x01\x02\x14\0"), about, end, path);
    at += 30 + path.length + data.length;
  }
  const list = Buffer.concat(index!);
  const tail = Buffer.alloc(18);
  tail.writeUInt16LE(Object.keys(files).length, 4);
  tail.writeUInt16LE(Object.keys(files).length, 6);
  tail.writeUInt32LE(list.length, 8);
  tail.writeUInt32LE(at, 12);
  return Buffer.concat([...parts!, list, Buffer.from("PK\x05\x06"), tail]);
}

test("a Word document gives its headings, paragraphs and tables", async () => {
  const p = (text: string, style = "") => `<w:p>${style && `<w:pPr><w:pStyle w:val="${style}"/></w:pPr>`}<w:r><w:t xml:space="preserve">${text}</w:t></w:r></w:p>`;
  const row = (...cells: string[]) => `<w:tr>${cells.map((c) => `<w:tc>${p(c)}</w:tc>`).join("")}</w:tr>`;
  const doc = await zip({ "word/document.xml": `<w:document><w:body>${p("Plan &amp; dates", "Heading1")}${p("We open on 3 March.")}<w:tbl>${row("Day", "Baker")}${row("Monday", "Noor")}</w:tbl></w:body></w:document>` });
  assert.deepEqual(await read("plan.docx", doc), { kind: "text", name: "plan.docx", text: "# Plan & dates\nWe open on 3 March.\nDay | Baker\nMonday | Noor", meta: "" });
  await assert.rejects(read("empty.docx", await zip({ "word/document.xml": "<w:document/>" })), /No words were found in empty\.docx/);
  await assert.rejects(read("broken.docx", "not a zip"), /damaged, or not the kind of file/);
});

test("slides are read in their order", async () => {
  const slide = (...lines: string[]) => `<p:sld>${lines.map((l) => `<a:p><a:r><a:t>${l}</a:t></a:r></a:p>`).join("")}</p:sld>`;
  const deck = await zip({ "ppt/slides/slide10.xml": slide("Last"), "ppt/slides/slide2.xml": slide("Prices", "Bun 2"), "ppt/slides/slide1.xml": slide("Welcome") });
  assert.equal((await read("deck.pptx", deck)).text, "[Slide 1]\nWelcome\n\n[Slide 2]\nPrices\nBun 2\n\n[Slide 10]\nLast");
});

test("any text file is read, whatever its name; a program or an old format is refused with a way out", async () => {
  assert.equal((await read("notes.md", "# Hi\n")).text, "# Hi\n");
  assert.equal((await read("Dockerfile", "FROM x")).kind, "text");
  assert.equal((await read("table.csv", "a,b")).kind, "csv");
  assert.equal((await read("wide.txt", Buffer.from("\ufeffünï", "utf16le"))).text, "ünï");
  assert.equal((await read("old.txt", Buffer.from([0x63, 0x61, 0x66, 0xe9]))).text, "café");
  await assert.rejects(read("setup.exe", Buffer.from([77, 90, 0, 1])), /not a file a model can read/);
  await assert.rejects(read("letter.doc", Buffer.from([0xd0, 0xcf, 0, 1])), /Save it as \.docx first/);
  await assert.rejects(read("nothing.txt", ""), /is empty/);
  assert.deepEqual(["a.PNG", "b.jpeg", "c.svg", "d.pdf"].map((n) => isPicture(new File(["x"], n))), [true, true, false, false]);
});

// --- PDF ---

const pdfOf = (...objects: (string | Buffer)[]) => Buffer.concat([Buffer.from("%PDF-1.7\n"), ...objects.flatMap((o, i) => [Buffer.from(`${i + 1} 0 obj\n`), Buffer.from(o as string, "latin1"), Buffer.from("\nendobj\n")])]);
const stream = (data: Buffer, dict = "") => Buffer.concat([Buffer.from(`<< /Length ${data.length} ${dict} >>\nstream\n`), data, Buffer.from("\nendstream")]);
const textOf = async (pdf: Uint8Array): Promise<string> => (await readPdf(new Uint8Array(pdf), "x.pdf")).text;
const TREE = ["<< /Type /Catalog /Pages 2 0 R >>", "<< /Type /Pages /Kids [3 0 R] /Count 1 /Resources << /Font << /F1 5 0 R >> >> >>", "<< /Type /Page /Parent 2 0 R /Contents 4 0 R >>"];
const PLAIN_FONT = "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>";

const ascii85 = (data: Buffer): string => {
  let out = "";
  for (let i = 0; i < data.length; i += 4) {
    const part = data.subarray(i, i + 4);
    let n = Buffer.concat([part, Buffer.alloc(4 - part.length)]).readUInt32BE();
    const five = Array.from({ length: 5 }, () => { const c = n % 85; n = Math.floor(n / 85); return String.fromCharCode(33 + c); }).reverse().join("");
    out += n === 0 && five === "!!!!!" && part.length === 4 ? "z" : five.slice(0, part.length + 1);
  }
  return `${out}~>`;
};

test("a PDF gives its lines, with the spaces between words that are only moved apart", async () => {
  const words = "BT /F1 12 Tf 72 700 Td (Opening \\(new\\) hours) Tj 0 -14 Td [(Mon) -600 (day) 20 (s)] TJ 0 -40 Td (Caf\\351) Tj ET";
  const said = "Opening (new) hours\nMon days\n\nCafé";
  for (const [how, content] of [["as it is", stream(Buffer.from(words))], ["packed", stream(await packed(words, "deflate"), "/Filter /FlateDecode")],
    ["packed twice", stream(Buffer.from(ascii85(await packed(words, "deflate"))), "/Filter [ /ASCII85Decode /FlateDecode ]")]] as const) {
    assert.equal(await textOf(pdfOf(...TREE, content, PLAIN_FONT)), said, how);
  }
});

test("a font's own table says what its codes mean, also for objects packed together", async () => {
  const table = "1 begincodespacerange <0000> <ffff> endcodespacerange 1 beginbfchar <0001> <0048> endbfchar 1 beginbfrange <0002> <0003> <0069> endbfrange";
  const inside = ["<< /Type /Font /Subtype /Type0 /ToUnicode 6 0 R /DescendantFonts [8 0 R] >>", "<< /Type /Font /DW 500 /W [1 [700 300]] >>"];
  const index = `5 0 8 ${inside[0]!.length + 1} `;
  const objects = pdfOf(...TREE, stream(Buffer.from("BT /F1 10 Tf 50 700 Td <000100020003> Tj ET")), "null", stream(await packed(table, "deflate"), "/Filter /FlateDecode"),
    stream(await packed(index + inside.join(" "), "deflate"), `/Type /ObjStm /N 2 /First ${index.length} /Filter /FlateDecode`));
  const pdf = Buffer.from(objects.toString("latin1").replace("5 0 obj\nnull\nendobj\n", ""), "latin1");
  assert.equal(await textOf(pdf), "Hij");
});

test("a PDF that cannot be read says why, and damaged ones do no harm", async () => {
  await assert.rejects(readPdf(Buffer.from("hello"), "x.pdf"), /not a valid PDF/);
  await assert.rejects(readPdf(Buffer.concat([pdfOf(...TREE), Buffer.from("trailer << /Encrypt 9 0 R >>")]), "x.pdf"), /protected with a password/);
  await assert.rejects(read("scan.pdf", pdfOf(...TREE, stream(Buffer.from("")), PLAIN_FONT)), /No words were found/);
  const whole = pdfOf(...TREE, stream(Buffer.from("BT /F1 12 Tf (Hello) Tj ET")), PLAIN_FONT);
  for (let cut = 20; cut < whole.length; cut += 23) await readPdf(new Uint8Array(whole.subarray(0, cut)), "x.pdf");
  const loop = pdfOf("<< /Type /Catalog /Pages 2 0 R >>", "<< /Type /Pages /Kids [2 0 R 2 0 R] >>");
  assert.equal(await textOf(loop), "");
});
