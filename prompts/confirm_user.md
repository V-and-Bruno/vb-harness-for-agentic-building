{{! SPDX-License-Identifier: LicenseRef-MITNC-1.0 }}
{{! Copyright 2026 V and Bruno LLC }}
The claim:
{{claim}}

The code it is about:
{{code}}
{{#if example}}

An existing test in this project, for its style and imports:
{{example}}
{{/if}}
{{#if notes}}

Notes on this project's stack (from the harness configuration):
{{#each notes as n}}
- {{n}}
{{/each}}
{{/if}}

Write the test at {{path}}.
