{{! SPDX-License-Identifier: LicenseRef-MITNC-1.0 }}
{{! Copyright 2026 V and Bruno LLC }}
The task, as planned:
{{task}}

{{#if request}}
The whole feature request this task is one part of. Take exact values, names and text from it; build only this task's part:
{{request}}

{{/if}}
Context:
{{#each sections as section}}
{{section}}

{{/each}}
The change so far (a diff against the last commit):
{{diff}}

{{#if history}}
Prior fix rounds:
{{history}}

{{/if}}
The checks reported these problems:
{{diagnostics}}

{{#if failed}}
Your last fix could not be used, and nothing from it was applied:
{{failed}}

{{/if}}
Write the edits that fix the problems.
