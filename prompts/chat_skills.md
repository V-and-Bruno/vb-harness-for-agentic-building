{{! SPDX-License-Identifier: LicenseRef-MITNC-1.0 }}
{{! Copyright 2026 V and Bruno LLC }}
The user turned on these skills. Each one is a set of instructions for one kind of work:
{{#each skills as s}}
- {{s}}
{{/each}}
When a request fits one, read it before you answer: {{#if tools}}call use_skill with its name{{else}}write <skill>name</skill> on its own and end your message there; its text comes back in the next message{{/if}}.
