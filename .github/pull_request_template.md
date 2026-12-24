## What and why

<!-- One or two sentences. Link the issue if there is one. -->

## Checks

There is no hosted CI. Run `npm run check` and paste its three lines:

```
types:      
guardrails: 
tests:      
```

OS and Node.js version:

- [ ] No guardrail test in `test/guardrails.test.ts` is weakened or deleted.
- [ ] No model names in `src/` or `prompts/`, no npm runtime dependencies, no subprocess outside `src/exec.ts`.
- [ ] Nothing personal or secret in the diff (local paths, usernames, keys, tokens).
- [ ] Any change of approach is recorded in `docs/decisions.md`.
