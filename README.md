# Secret Vault

![Secret Vault: a panel listing masked API keys, and a private popup asking for a key](images/cover.jpg)

Agents ask for API keys through a private macOS popup. The key goes to Orca's encrypted store, scoped to
the project, and never enters the chat.

## What it does in version 0.1.0

### Agent tools

Claude Code, Codex and Grok get ten tools: `request_secret`, `run_with_secrets`, `authenticated_request`, `inspect_secret` (also shows how a key is guarded), `list_secrets`, `save_secret_from_file`, `save_secret`, `delete_secret`, `hook_status` and `test_redaction`. The agent never sees a value that you type or that is saved from a file. Commands that need a key run inside the plugin and return masked output. Reversed, base64, hex, URL-encoded and spaced-out copies are masked too, and you can switch that off.

### Saving a key an agent already has

`save_secret_from_file` stores a key from a file the agent names. The file is best written with `umask 077`, or `chmod 600`, straight from the command that makes the key, so the key never passes through the agent. A dialog shows the name, the masked ending, the recognized provider and the file's path, warns if other users could read the file, and can delete the file after saving. `save_secret` takes a key the agent already holds. That key was already in the conversation, so rotate it afterwards.

Every save needs your approval in a dialog, the dialog says when a key is being replaced, and one dialog is open at a time. The setting "Let agents save a key they already have" is on by default. An env file with several variables is refused.

### Deleting a key for an agent

`delete_secret` asks you in a dialog where Escape cancels and Return does nothing, so a deletion takes a deliberate click. The dialog shows the key's name, masked ending, shape, length and when it was saved and last used, and says it cannot be undone. The setting "Let agents ask to delete a key" is on by default. Deleting a key from the vault does not revoke it at the provider.

### Web requests

`authenticated_request` makes an https call to a public site with the key added by the vault, so no shell is needed. The first time a key goes to a site you are asked to allow it once or always for that key, and "Forget sites" in the key's settings undoes it. Redirects keep the key only on the same site. Keys with a command allowlist cannot be used this way. The answer is masked, capped at 200 KB, and only a few headers come back.

### The panel

The Secret Vault panel holds each project's keys, with replace, delete, expiry, approve on use, command allowlists and an activity log. The Setup tab connects the agents in one click. The copy button next to a key copies its name, or the key itself if you change "Copy button copies" in Setup.

A search box at the top of the Keys tab finds keys by name or detected format. Partial names, letters typed in order ("oaik" finds `OPENAI_API_KEY`) and small typos all match, best matches first. If nothing in the current project matches, it says which other project has a match.

### Per-key controls

All of these are off until you turn them on:

- approve on use: once, per session, for 1 hour, or always for the same arguments
- a command allowlist: a key with a rule only runs as a direct command that matches it by program name, from a program found in a system folder, in a short fixed environment
- an expiry date, which blocks use and sends reminders at 14, 7 and 1 days
- rotation reminders, 90 days by default
- an activity log of names, actions and outcomes, without any command text

### More agents

Gemini CLI, Qwen Code, Cursor, Droid, Copilot CLI and Kimi CLI are included in "Set up everything" when installed, and each has its own switch in the Setup tab. They are built from each agent's documentation and marked Untested until checked on a real install. Copilot CLI and Kimi CLI have no hook that can stop a message before it is sent, so they get the tools only.

### Claude guard

In Claude Code, a hook refuses reading `.env`, dumping the environment, reading the store, and literal keys in commands. The other agents cannot be blocked this way.

## Limits to know

The vault keeps keys out of chat and out of what an agent can read. An agent that you let run commands can still misuse a key those commands receive.

- A command that gets a key can send it anywhere. Masking only hides what the command prints, so a command can write the key to a file, send it over the network or print pieces of it that are not masked. The per-key command allowlist, approve on use and the approved-sites list for web requests are what limit use. A new key has none of them on, so turn on approve on use or an allowlist for keys that matter.
- Agents run as your user. A determined process running as you can read Orca's key store.
- Projects are told apart by folder. Nothing can prove a request really came from the folder it names, so a process can ask for another project's keys by naming its folder.
- "Always allow" remembers the arguments only. A script or program those arguments run can change later.
- An allowlist covers the program and its arguments. If an allowed program runs files the agent can edit (a build script, `npm test`), the agent controls what it does. A rule with a bare name (`curl`) runs the program found in a system or tool folder (Homebrew, nvm, `~/.local/bin` and similar), never one from the project or `/tmp`. A rule with a full path (`/opt/tools/run`) is trusted exactly as written. An agent that can write into one of those tool folders can still replace a program there.
- A copied key sits on the clipboard. With "Copy button copies" set to the key itself, the key is removed after 30 seconds if nothing else was copied since. Other apps can read it until then, and a clipboard manager may keep it.
- Keys shorter than 8 characters are refused because they cannot be hidden reliably in output.
- In Copilot CLI and Kimi CLI, a key you paste into chat reaches the model, because neither has a hook that can stop a message.
- An agent working in an SSH or WSL workspace cannot reach the plugin's socket, which lives on your desktop.
- Orca encrypts saved keys with the `orca Safe Storage` Keychain entry. If you move to a new Mac without that entry, the key names still show but the values cannot be read, and you replace each one with the pencil button.
- The plugin runs on macOS only, because its popups use `osascript`.

Found a security problem? See [SECURITY.md](SECURITY.md).

## Help wanted

Three parts need people with agents, keys or computers I do not have. Open an issue or a pull request; [CONTRIBUTING.md](CONTRIBUTING.md) says how to report what you tried.

### Check the other agents

Claude Code, Codex and Grok were run for real. Gemini CLI, Qwen Code, Cursor, Droid, Copilot CLI and Kimi CLI were built from their documentation only and are marked Untested in the Setup tab. If you use one, tell us whether the tool registers, whether the key check holds a message back, and what its config looks like. Cursor's hook file layout and whether its CLI runs the hook at all are the biggest unknowns.

### Check the key formats

38 key formats from about 27 providers are recognized, taken from public lists (gitleaks, OpenRouter and others). Each one checks the shape without contacting the provider, and only a complete, correctly shaped key triggers the chat guard. If a real key of yours is missed, or something harmless is caught, send the provider, its length and its prefix. Keep the key itself private.

### Windows and Linux

The plugin is macOS only today. Native dialogs use `osascript`, the clipboard uses `pbpaste` and `pbcopy`, the agent connection is a Unix socket under `~/.orca-secret`, and agent setup runs through a login shell. A Windows port needs dialogs (PowerShell or WinForms), a clipboard reader, a named pipe in place of the socket, and a shell step that suits PowerShell. If you can develop and test on Windows, this is the largest piece of work.

## Install

Requires Orca (host plugin API 1.10, `orca` >= 1.4.259) on macOS.

    git clone https://github.com/evanbcarr/orca-secret-vault.git
    orca plugin dev load ./orca-secret-vault
    orca plugin dev load ./orca-secret-vault --approve <fingerprint>

Loading changes your live Orca. Once it is loaded, open the Secret Vault panel, where the first run offers one
"Set up everything" step for every installed agent.

## Develop

    orca plugin validate .
    orca plugin test .
    orca plugin check .

## License

MIT, see [LICENSE](LICENSE).
