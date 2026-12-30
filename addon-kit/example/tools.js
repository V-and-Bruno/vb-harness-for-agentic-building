// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

import { inWords, load } from "./numbers.js";

// A chat can ask "How is my shop doing?" and the model looks here, also while this add-on is closed.
export async function shop_week() {
  const { shop, week, rows } = await load();
  return `${shop}, ${week}\n${inWords(rows)}`;
}
