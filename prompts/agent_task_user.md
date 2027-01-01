{{! SPDX-License-Identifier: Apache-2.0 }}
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
{{#if examples}}
Results the request asks for, worked out before the code. The harness makes these calls itself when you finish:
{{examples}}
If one of them contradicts the request, follow the request and say so in finish. Never write code for these inputs alone.

{{/if}}
Start by finding the code this task concerns.
