# Contributing

The most useful contributions right now are tests on setups I do not have.

## Reporting an agent check

Say which agent and version, your OS, and what happened when you turned its switch on in the Setup tab:

1. Did the Secret Vault tool appear in a new session of the agent (ask it to run `list_secrets`)?
2. If the agent has a key check: paste a made-up key of a recognized shape (never a real one) into the chat. Was the message held back?
3. What does the agent's own config look like afterwards? Paste the relevant lines only, with anything private removed.

A fix that matches what you saw is the best report. The agent table is `src/agents.ts`, registration is `src/register.ts` and the hook files are `src/prompt-guard.ts`.

## Reporting a key format

Send the provider, the key's length and its prefix, and keep the key itself private. Formats live in `src/formats.ts`, each with a test pattern.

## Windows

Open an issue first so the work can be split. The macOS-only parts are the dialogs (`src/prompt.ts`, `src/rich-dialog.ts`), the clipboard (`src/clipboard.ts`), the socket (`src/vault.ts`, `bin/lib.mjs`) and the login-shell steps (`src/register.ts`, `src/codex-trust.ts`).

## Before a pull request

    orca plugin validate .
    orca plugin test .
    orca plugin check .

Keep real keys out of tests and examples. Use made-up values of the right shape.

By contributing you agree your work is released under the MIT license.
