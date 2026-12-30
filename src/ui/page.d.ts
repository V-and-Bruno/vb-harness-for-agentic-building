// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

// Only for checking the types of the page's scripts (tsconfig.page.json); nothing of this runs. The page has HTML and SVG
// elements only, and looks for HTML ones: a search by class gives one of those.

interface ParentNode {
  querySelector<K extends keyof HTMLElementTagNameMap>(selectors: K): HTMLElementTagNameMap[K] | null;
  querySelector(selectors: string): HTMLElement | null;
  querySelectorAll<K extends keyof HTMLElementTagNameMap>(selectors: K): NodeListOf<HTMLElementTagNameMap[K]>;
  querySelectorAll(selectors: string): NodeListOf<HTMLElement>;
}
interface Element extends HTMLOrSVGElement {
  closest(selector: string): HTMLElement | null;
}
interface HTMLElement {
  /** a menu (dom.js): how to close it, and the button it belongs to */
  shut?: () => void;
  anchor?: HTMLElement;
}
interface FocusOptions {
  focusVisible?: boolean;
}
