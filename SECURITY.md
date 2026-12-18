# Security policy

Secret Vault handles API keys, so reports are taken seriously.

## Reporting a problem

Please do not open a public issue for a security problem. Use GitHub's private vulnerability reporting on this repository (the **Security** tab, then **Report a vulnerability**).

Include what you did, what you expected and what happened, the version (see `orca-plugin.json`), and your macOS version and agent. Never include a real key: use a made-up value of the right shape.

I aim to answer within a few days. This is a small project run in spare time, so please allow for that.

## What counts

- A way for an agent, a web server or a file to learn a stored key, or to use a key it should not be allowed to use, beyond the limits written in the README.
- A way to bypass a command allowlist, approve on use, the approved-sites list, or the chat guard.
- A way to make the plugin damage an agent's configuration or run code it was not asked to run.

## What is already a known limit

The README's "Limits to know" lists what this plugin does not promise: it guards against accidents and prompt-injected agents, a determined process running as you can still read the store, a command that gets a key can still send it elsewhere, and projects are told apart by folder. A report that restates one of those is welcome as a suggestion but is not a vulnerability.

## Supported versions

Only the latest release is supported.
