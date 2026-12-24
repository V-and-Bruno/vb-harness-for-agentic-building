{{! SPDX-License-Identifier: LicenseRef-MITNC-1.0 }}
{{! Copyright 2026 V and Bruno LLC }}
The task, as planned:
{{task}}

{{#if request}}
The whole feature request this task is one part of. The request is the authority on exact values, names and text; test only this task's part:
{{request}}

{{/if}}
{{#if done}}
Tasks already done in this run:
{{#each done as d}}
- {{d}}
{{/each}}

{{/if}}
Start by reading how this project's tests are written.
