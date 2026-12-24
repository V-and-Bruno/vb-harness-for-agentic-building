{{! SPDX-License-Identifier: LicenseRef-MITNC-1.0 }}
{{! Copyright 2026 V and Bruno LLC }}
The task, as planned:
{{task}}

{{#if request}}
The whole feature request this task is one part of. Take exact values, names and text from it; build only this task's part:
{{request}}

{{/if}}
{{#if done}}
Tasks already done in this run:
{{#each done as d}}
- {{d}}
{{/each}}

{{/if}}
Start by finding the code this task concerns.
