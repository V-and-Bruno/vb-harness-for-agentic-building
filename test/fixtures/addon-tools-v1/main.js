import { total } from "./calc.js"; vbh.storage.get("rows").then((rows) => { document.title = String(total(rows ?? [], "Ann")); });
