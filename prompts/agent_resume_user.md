{{! SPDX-License-Identifier: LicenseRef-MITNC-1.0 }}
{{! Copyright 2026 V and Bruno LLC }}
An earlier attempt at this task stopped before it was done. {{why}} This is a new conversation, but its changes are still in the repository: build on them and do not start again.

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
{{#unless files}}
It changed no files.

{{else}}
Files it changed: {{files}}

{{/unless}}
{{#if diff}}
Its changes:
{{diff}}

{{/if}}
{{#if calls}}
Its last tool calls. Do not repeat what did not work:
{{calls}}

{{/if}}
{{#if lastWords}}
Its last message:
{{lastWords}}

{{/if}}
{{#if checks}}
The harness ran the task's checks just now:
{{checks}}

Do only what these results and the task still need. Add nothing else.
{{else}}
Find what is still missing and do only that. Run the checks that apply.
{{/if}}
The task ends only when you call the finish tool. Saying that you are done in a message does not finish it.
