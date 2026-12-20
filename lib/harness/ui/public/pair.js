// SPDX-License-Identifier: LicenseRef-MITNC-1.0
// Copyright 2026 V and Bruno LLC
//
// LAN mode's pairing page: sends the code typed here; on success the server sets the session cookie and the app
// loads. Text from the server goes into the page with textContent only.
"use strict";

(() => {
  const root = document.documentElement;
  const rawMode = root.getAttribute("data-mode");
  if (!rawMode || rawMode === "{{MODE}}") {
    let saved = null;
    try { saved = localStorage.getItem("harness.mode"); } catch (e) { /* storage may be off */ }
    root.setAttribute("data-mode", saved === "dark" || saved === "light" ? saved : "system");
  }

  const form = document.getElementById("pair-form");
  const code = document.getElementById("code");
  const msg = document.getElementById("msg");
  const cleanDigits = (value) => String(value || "").replace(/\D/g, "").slice(0, 6);

  code.addEventListener("input", () => {
    const cleaned = cleanDigits(code.value);
    if (code.value !== cleaned) code.value = cleaned;
  });
  code.addEventListener("paste", (ev) => {
    const text = (ev.clipboardData || window.clipboardData).getData("text");
    if (text === undefined || text === null) return;
    ev.preventDefault();
    code.value = cleanDigits(text);
  });

  form.addEventListener("submit", async (ev) => {
    ev.preventDefault();
    const digits = cleanDigits(code.value);
    code.value = digits;
    if (digits.length !== 6) {
      msg.textContent = "Enter the 6-digit pairing code.";
      code.focus();
      return;
    }
    msg.textContent = "Pairing…";
    try {
      const res = await fetch("/api/lan/pair", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ code: digits }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "HTTP " + res.status);
      msg.textContent = "Paired. Opening the app…";
      window.location.replace("/");
    } catch (e) {
      msg.textContent = e.message;
      code.select();
    }
  });
  code.focus();
})();
