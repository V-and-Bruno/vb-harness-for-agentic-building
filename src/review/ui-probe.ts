// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

// Hardened pure evaluators for zero-VLM UI physics probing in Extreme careful mode (zero dependencies).
// Avoids two known false-positive traps from field runs:
//   1. Gradient / pseudo-element (::before / ::after) button backgrounds yielding false 1:1 contrast ratios.
//   2. Navigation buttons targeting the already-active empty view appearing as dead controls.

export type Rgba = readonly [number, number, number, number];

export interface ContrastSample {
  text: string;
  fg: Rgba;
  bg: Rgba;
  fontSizePx: number;
  hasBackgroundImage: boolean;
  hasPseudoBackground: boolean;
}

export interface ActionDeltaSample {
  label: string;
  isCurrentViewNav: boolean;
  visibleDelta: number;
  srOnlyDelta: boolean;
  focusBefore: string;
  focusAfter: string;
}

export interface UiIssue {
  kind: "contrast" | "dead-control" | "sr-only-trap" | "focus-loss" | "overflow" | "occlusion";
  detail: string;
}

function channelLum(c: number): number {
  const s = c / 255;
  return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
}

/** WCAG 2.x relative luminance contrast ratio between two opaque RGB(A) colors. */
export function computeContrastRatio(fg: Rgba, bg: Rgba): number {
  const l1 = 0.2126 * channelLum(fg[0]) + 0.7152 * channelLum(fg[1]) + 0.0722 * channelLum(fg[2]);
  const l2 = 0.2126 * channelLum(bg[0]) + 0.7152 * channelLum(bg[1]) + 0.0722 * channelLum(bg[2]);
  const lighter = Math.max(l1, l2);
  const darker = Math.min(l1, l2);
  return (lighter + 0.05) / (darker + 0.05);
}

/** Skip flat backgroundColor contrast math when a gradient/image or pseudo-element owns the painted surface. */
export function shouldCheckContrast(sample: ContrastSample): boolean {
  return !sample.hasBackgroundImage && !sample.hasPseudoBackground && sample.text.trim().length > 0;
}

/** Evaluate contrast only on reliably measurable flat surfaces. */
export function evaluateContrast(sample: ContrastSample): UiIssue | null {
  if (!shouldCheckContrast(sample)) return null;
  const ratio = computeContrastRatio(sample.fg, sample.bg);
  const min = sample.fontSizePx >= 18 ? 3.0 : 4.5;
  if (ratio >= min) return null;
  return { kind: "contrast", detail: `${sample.text.trim().slice(0, 40)}: contrast ${ratio.toFixed(2)}:1 below ${min}:1` };
}

/** Skip navigation controls that target the view already on screen (e.g. clicking New chat on an empty Home view). */
export function evaluateUiActionDelta(sample: ActionDeltaSample): UiIssue[] {
  const issues: UiIssue[] = [];
  if (sample.srOnlyDelta && sample.visibleDelta === 0) {
    issues.push({ kind: "sr-only-trap", detail: `${sample.label}: screen-reader text changed with no visible viewport change` });
  } else if (!sample.isCurrentViewNav && sample.visibleDelta === 0 && !sample.srOnlyDelta) {
    issues.push({ kind: "dead-control", detail: `${sample.label}: click produced no visible or screen-reader change` });
  }
  if (sample.focusBefore !== "BODY" && sample.focusAfter === "BODY") {
    issues.push({ kind: "focus-loss", detail: `${sample.label}: focus dropped to BODY after interaction` });
  }
  return issues;
}

/** Flag document-level horizontal overflow and occluded interactive hit targets. */
export function evaluateViewportGeometry(input: {
  viewport: string;
  overflowPx: number;
  occludedLabels: readonly string[];
}): UiIssue[] {
  const issues: UiIssue[] = [];
  if (input.overflowPx > 1) {
    issues.push({ kind: "overflow", detail: `${input.viewport}: horizontal overflow of ${Math.round(input.overflowPx)}px` });
  }
  for (const label of input.occludedLabels) {
    issues.push({ kind: "occlusion", detail: `${input.viewport}: control "${label}" is covered by another element` });
  }
  return issues;
}
