// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

// Works on each page after it was parsed. A page is what a model wrote, so nothing in it is code: HTML becomes the text it is, links go to
// pages of this site or to the web, and pictures are the ones the user or the project gave. Then the few blocks get their look.

const WEB = /^(?:https?:\/\/|mailto:)/i;
const BLOCKS = { steps: "vb-steps", cards: "vb-cards", files: "vb-files", big: "vb-big" };

/** @param book the harness's data: the pages by name, and the pictures by name */
export function kit(book) {
  const { pages, pictures } = book;
  const text = (value) => ({ type: "text", value });
  const link = (url) => {
    if (WEB.test(url)) return url;
    const [path, anchor] = url.split("#");
    if (path === "" && anchor) return `#${anchor}`;
    const name = path.replace(/^(?:\.{0,2}\/)+/, "").replace(/(?:index)?\.mdx?$/, "").replace(/\/$/, "") || "index";
    return Object.hasOwn(pages, name) ? `${name === "index" ? "/" : `/${name}/`}${anchor ? `#${anchor}` : ""}` : null;
  };
  const picture = (node) => {
    const known = Object.hasOwn(pictures, node.url) ? pictures[node.url] : null;
    if (known === null) return text(node.alt ? `[${node.alt}]` : "");
    const shown = (file, more) => ({ type: "image", url: `/pictures/${file}`, alt: node.alt || known.alt || "", title: null, data: { hProperties: { loading: "lazy", ...(known.width ? { width: known.width, height: known.height } : {}), ...more } } });
    const all = known.dark ? [shown(known.file, { class: "vb-day" }), shown(known.dark, { class: "vb-night" })] : [shown(known.file, known.card ? { class: "vb-card" } : {})];
    return { type: "emphasis", children: [...all, ...(node.title ? [{ type: "emphasis", children: [text(node.title)], data: { hName: "span", hProperties: { class: "vb-caption" } } }] : [])], data: { hName: "span", hProperties: { class: "vb-picture" } } };
  };
  const walk = (node) => {
    if (!Array.isArray(node.children)) return;
    node.children = node.children.flatMap((child) => {
      if (child.type === "html") return node.type === "root" || node.type === "containerDirective" ? [{ type: "paragraph", children: [text(child.value)] }] : [text(child.value)];
      if (child.type === "image") return [picture(child)];
      if (child.type === "imageReference") return [text(child.alt ?? "")];
      if (child.type === "definition") return WEB.test(child.url) ? [child] : [];
      walk(child);
      if (child.type === "link") {
        const url = link(child.url);
        return url === null ? child.children : [{ ...child, url }];
      }
      if (child.type === "containerDirective" && Object.hasOwn(BLOCKS, child.name)) return [{ ...child, attributes: {}, data: { hName: "div", hProperties: { class: BLOCKS[child.name] } } }];
      // Anything else a directive could say, such as attributes, is not ours to give away.
      if (/Directive$/.test(child.type)) return [{ ...child, attributes: {} }];
      return [child];
    });
  };
  return (tree) => walk(tree);
}
