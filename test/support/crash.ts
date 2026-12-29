// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

// Carries a list out, or undoes it, and dies before the thing with this number: as if the power went.
import { Carrier } from "../../src/ui/carrier.ts";

const [own = "", me = "", id = "", what = "", at = "0", disk = ""] = process.argv.slice(2);
let n = 0;
const carrier = new Carrier(own, { env: { USERPROFILE: me, HOME: me }, own }, (act) => {
  if (n++ === Number(at)) process.exit(9);
  if (disk === "other" && act.startsWith("move ")) throw Object.assign(new Error("another disk"), { code: "EXDEV" });
});
if (what === "undo") await carrier.undo(id);
else await carrier.carryOut(id, carrier.get(id).steps.map((s) => s.n));
