import { execFile as realExecFile } from 'node:child_process'

type Exec = typeof realExecFile

/** A dialog that ends sooner than this without an answer could not be built, so a plainer one may stand in. Later than this, the person saw it. */
export const FAILED_FAST_MS = 1500

export type RichPrompt = {
  heading: string
  body?: string
  items: { name: string; detail: string; note?: string }[]
  footer?: string
  /** An SF Symbol name for the icon. */
  symbol?: string
}

export type RichSpec = RichPrompt & { buttons: string[]; decline: number; dry?: boolean }

// A real macOS alert, built through the system's own scripting bridge so nothing has to be compiled. The first button is the
// default (the blue one, Return); the decline button answers Escape. Text is passed as data, never spliced into the script.
export const RICH_SCRIPT = `
ObjC.import('AppKit');
function label(text, font, color) {
  var l = $.NSTextField.labelWithString($(text));
  if (font) l.font = font;
  if (color) l.textColor = color;
  return l;
}
function run(argv) {
  var spec = JSON.parse(argv[0]);
  var app = $.NSApplication.sharedApplication;
  app.setActivationPolicy($.NSApplicationActivationPolicyAccessory);
  var alert = $.NSAlert.alloc.init;
  alert.messageText = $(spec.heading);
  if (spec.body) alert.informativeText = $(spec.body);
  try {
    var img = $.NSImage.imageWithSystemSymbolNameAccessibilityDescription($(spec.symbol || 'key.fill'), $());
    img.size = $.NSMakeSize(48, 48);
    alert.icon = img;
  } catch (e) {}
  var stack = $.NSStackView.alloc.init;
  stack.orientation = $.NSUserInterfaceLayoutOrientationVertical;
  stack.alignment = $.NSLayoutAttributeLeading;
  stack.spacing = 10;
  var mono = $.NSFont.monospacedSystemFontOfSizeWeight(13, $.NSFontWeightSemibold);
  var monoLight = $.NSFont.monospacedSystemFontOfSizeWeight(13, $.NSFontWeightRegular);
  var small = $.NSFont.systemFontOfSize(11);
  spec.items.forEach(function (item) {
    var row = $.NSStackView.alloc.init;
    row.orientation = $.NSUserInterfaceLayoutOrientationVertical;
    row.alignment = $.NSLayoutAttributeLeading;
    row.spacing = 1;
    row.addArrangedSubview(label(item.name, mono, $.NSColor.labelColor));
    row.addArrangedSubview(label(item.detail, monoLight, $.NSColor.secondaryLabelColor));
    if (item.note) row.addArrangedSubview(label(item.note, small, $.NSColor.systemOrangeColor));
    stack.addArrangedSubview(row);
  });
  if (spec.footer) stack.addArrangedSubview(label(spec.footer, small, $.NSColor.secondaryLabelColor));
  stack.layoutSubtreeIfNeeded;
  var size = stack.fittingSize;
  stack.frame = $.NSMakeRect(0, 0, Math.max(300, size.width), size.height);
  alert.accessoryView = stack;
  spec.buttons.forEach(function (b) { alert.addButtonWithTitle($(b)); });
  var buttons = alert.buttons;
  if (spec.decline >= 0 && spec.decline < spec.buttons.length) buttons.objectAtIndex(spec.decline).keyEquivalent = $('\\u001b');
  if (spec.dry) return 'ok';
  app.activateIgnoringOtherApps(true);
  alert.window.level = $.NSModalPanelWindowLevel;
  alert.window.center;
  // The scripting bridge runs a method with no arguments as soon as it is read, and hands back its answer; some macOS versions hand back
  // the method instead. Read it once, and call the result only when it is a function.
  var result = alert.runModal;
  var code = typeof result === 'function' ? result.call(alert) : result;
  return String(Number(code) - 1000);
}
`

/**
 * Resolves the index of the button pressed, null when there was no answer (timed out, closed or ended from outside, or it failed after the person
 * could already see it), and rejects only when the dialog could not be built at all, which is the only time a caller may show a plainer one.
 */
export function richChoose(spec: RichSpec, timeoutMs: number, options: { exec?: Exec; failedFastMs?: number; log?: (message: string) => void } = {}): Promise<number | null> {
  const run = options.exec ?? realExecFile
  const fast = options.failedFastMs ?? FAILED_FAST_MS
  const started = Date.now()
  return new Promise((resolve, reject) => {
    run(
      'osascript',
      ['-l', 'JavaScript', '-e', RICH_SCRIPT, '--', JSON.stringify(spec)],
      { timeout: timeoutMs, maxBuffer: 1 << 20 },
      (error, stdout, stderr) => {
        if (error) {
          const e = error as { killed?: boolean; signal?: string | null; code?: unknown }
          const took = Date.now() - started
          options.log?.(`rich dialog ended with an error after ${took} ms (signal ${e.signal ?? 'none'}, code ${String(e.code ?? 'none')}): ${String(stderr ?? '').trim().slice(0, 200)}`)
          // Ended from outside, timed out, or failed after it had been on screen: no answer, never a second dialog.
          if (e.killed || e.signal || took > fast) return resolve(null)
          return reject(error)
        }
        const n = Number(String(stdout).trim())
        if (spec.dry) return resolve(String(stdout).trim() === 'ok' ? -1 : null)
        resolve(Number.isInteger(n) && n >= 0 && n < spec.buttons.length ? n : null)
      }
    )
  })
}
