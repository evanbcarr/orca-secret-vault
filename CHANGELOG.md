# Changelog

## 0.1.0

First release.

- Agents ask for keys through a private macOS popup; keys are kept per project in Orca's key store and never enter the chat.
- Commands that need a key run inside the plugin with masked output. Per-key approve on use, command allowlists, expiry, rotation reminders and an activity log are optional.
- `authenticated_request` makes https calls with a key added by the vault, to sites you approve.
- A chat guard holds back messages that contain a recognized key and offers to save it.
- Agents can save a key from a file (so it never passes through them) or directly, and can ask to delete a key; you approve each in a dialog.
- A panel with key list, fuzzy search, paste import, activity log and one-click setup for nine agents. Six of the agents (Gemini CLI, Qwen Code, Cursor, Droid, Copilot CLI, Kimi CLI) are built from their documentation and untested.
- A Setup setting chooses whether the panel's copy button copies a key's name (default) or the key itself, which is cleared from the clipboard after 30 seconds.
- macOS only.
