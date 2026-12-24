// SPDX-License-Identifier: LicenseRef-MITNC-1.0
// Copyright 2026 V and Bruno LLC

// The pairing page of LAN mode: sends the code typed here. The server then sets a session cookie, and the app loads.

const code = document.getElementById("code");
const msg = document.getElementById("msg");
const digits = () => code.value.replace(/\D/g, "").slice(0, 6);

code.addEventListener("input", () => { if (code.value !== digits()) code.value = digits(); });
document.getElementById("pair-form").addEventListener("submit", async (ev) => {
  ev.preventDefault();
  if (digits().length !== 6) {
    msg.textContent = "The code has 6 digits.";
    return code.focus();
  }
  msg.textContent = "Pairing…";
  try {
    const res = await fetch("/api/lan/pair", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ code: digits() }) });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error ?? `HTTP ${res.status}`);
    location.replace("/");
  } catch (e) {
    msg.textContent = e.message;
    code.select();
  }
});
code.focus();
