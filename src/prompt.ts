import { execFile } from 'node:child_process'
import { richChoose, type RichPrompt } from './rich-dialog'

let logDialog: (message: string) => void = () => {}
/** Where dialog trouble is reported (never what a dialog says about a key). */
export function setDialogLog(fn: (message: string) => void): void {
  logDialog = fn
}

const SCRIPT = [
  'on run argv',
  '  set theMessage to item 1 of argv',
  '  set theTitle to item 2 of argv',
  '  tell current application to activate',
  '  display dialog theMessage with title theTitle default answer "" with hidden answer buttons {"Cancel", "Save"} default button "Save" cancel button "Cancel" with icon note giving up after 300',
  'end run'
]

/** `button returned:Save, text returned:VALUE, gave up:false` */
export function parseDialog(output: string, button = 'Save'): string | null {
  const match = new RegExp(`button returned:${button}, text returned:([\\s\\S]*?), gave up:(true|false)\\s*$`).exec(output)
  if (!match || match[2] === 'true') return null
  return match[1]
}

/** A native macOS password box. The value goes from the dialog to this process only. */
export function askHidden(prompt: { title: string; message: string }): Promise<string | null> {
  return new Promise((resolve) => {
    const args = SCRIPT.flatMap((line) => ['-e', line])
    execFile(
      'osascript',
      [...args, '--', prompt.message, prompt.title],
      { timeout: 310_000, maxBuffer: 1 << 20 },
      (error, stdout) => resolve(error ? null : parseDialog(stdout))
    )
  })
}

const CHOOSE = [
  'on run argv',
  '  set thePrompt to item 1 of argv',
  '  set theTitle to item 2 of argv',
  '  set theItems to items 3 thru -1 of argv',
  '  tell current application to activate',
  '  set r to choose from list theItems with prompt thePrompt with title theTitle default items {item 1 of theItems} OK button name "Choose" cancel button name "Deny"',
  '  if r is false then return "Deny"',
  '  return item 1 of r',
  'end run'
]

/**
 * A native choice. With `rich` and three buttons or fewer it is a proper macOS alert (icon, monospaced details, real buttons, the first
 * one the default). Anything else, or any trouble building the alert, falls back to the plain list so a choice is never lost.
 * No answer within the time is null, which the vault treats as a refusal.
 */
export async function chooseOne(prompt: { title: string; message: string; choices: string[]; timeoutMs?: number; rich?: RichPrompt; declineIndex?: number }): Promise<string | null> {
  const timeout = prompt.timeoutMs ?? 60_000
  if (prompt.rich && prompt.choices.length >= 2 && prompt.choices.length <= 3 && process.platform === 'darwin') {
    try {
      const index = await richChoose({ ...prompt.rich, buttons: prompt.choices, decline: prompt.declineIndex ?? prompt.choices.length - 1 }, timeout, { log: logDialog })
      return index === null ? null : (prompt.choices[index] ?? null)
    } catch (error) {
      // The alert could not be built here, and nothing was shown: use the list below.
      logDialog(`the native alert could not be built, so the plain list is used: ${error instanceof Error ? error.message.slice(0, 160) : String(error).slice(0, 160)}`)
    }
  }
  return chooseFromList(prompt, timeout)
}

function chooseFromList(prompt: { title: string; message: string; choices: string[] }, timeoutMs: number): Promise<string | null> {
  return new Promise((resolve) => {
    const args = CHOOSE.flatMap((line) => ['-e', line])
    execFile(
      'osascript',
      [...args, '--', prompt.message, prompt.title, ...prompt.choices],
      { timeout: timeoutMs, maxBuffer: 1 << 20 },
      (error, stdout) => resolve(error ? null : stdout.trim() || null)
    )
  })
}

const ASK_TEXT = [
  'on run argv',
  '  set theMessage to item 1 of argv',
  '  set theTitle to item 2 of argv',
  '  tell current application to activate',
  '  display dialog theMessage with title theTitle default answer "" buttons {"Cancel", "Next"} default button "Next" cancel button "Cancel" with icon note giving up after 300',
  'end run'
]

/** A native text box with the cursor already in it and Enter as the default button. For names, never values. */
export function askText(prompt: { title: string; message: string }): Promise<string | null> {
  return new Promise((resolve) => {
    const args = ASK_TEXT.flatMap((line) => ['-e', line])
    execFile(
      'osascript',
      [...args, '--', prompt.message, prompt.title],
      { timeout: 310_000, maxBuffer: 1 << 20 },
      (error, stdout) => resolve(error ? null : parseDialog(stdout, 'Next'))
    )
  })
}
