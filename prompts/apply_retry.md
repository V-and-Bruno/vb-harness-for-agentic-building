{{! SPDX-License-Identifier: LicenseRef-MITNC-1.0 }}
{{! Copyright 2026 V and Bruno LLC }}
Some of your edits could not be applied:
{{rejections}}
{{#if staged}}

Your accepted edits were applied first, so the file has changed. Copy each "search" from it as it is now:
{{staged}}
{{/if}}

{{#if hasKept}}
Your other edits were valid and kept. Send corrected versions of only the rejected edits in the same JSON format, or reply with {"edits": [], "tests": [], "notes": "..."} to drop the rejected edits and apply the remaining valid ones. Copy each "search" text exactly from the current file.
{{else}}
Send corrected versions of only the rejected edits, in the same JSON format. Copy each "search" text exactly from the current file.
{{/if}}
