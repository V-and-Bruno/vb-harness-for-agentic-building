# Security policy

The harness runs commands in your repositories and serves a local web app, so we take security reports seriously.

## Reporting a vulnerability

Please report vulnerabilities privately through GitHub's **"Report a vulnerability"** button on this repository's
Security tab. Do not open a public issue.

Include what you found, how to reproduce it, and the impact you expect. We aim to acknowledge reports within a few
working days.

## Scope

Especially interesting:

- a way for model output or repository content to run a command, write outside the run's worktree, or reach the
  network;
- a way for a web page to drive the local app (DNS rebinding, cross-site requests, HTML injection);
- API keys or tokens ending up in logs, records or prompts.

## Known advisories

| Advisory | Affects the harness? | Notes |
| --- | --- | --- |
| [ruby2shell](https://verialabs.com/ruby2shell/), GHSA-34m4-m9fh-gqp5 (Ruby heap overflow in case conversion) | **No** | Since 1.0 the harness does not use Ruby. The Ruby versions 0.1.66 to 0.1.x avoided the affected calls; before 0.1.66 only `harness demo`'s scripted model server on 127.0.0.1 could reach one. If you still run a 0.x version, update the harness, and Ruby to 3.3.14, 3.4.13, 4.0.10 or newer. |

## Supported versions

Only the latest release is supported.
