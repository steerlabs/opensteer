import { menuBarPlatformText, menuBarWords } from "@opensteer/client/computers";
import type { BrowserWindow, BrowserWindowConstructorOptions, MessageBoxOptions } from "electron";
import { auxiliaryWindowOptions } from "./auxiliary-window.js";
import type { QuitConfirmation } from "./background-mode.js";

/** The transparent window Quit Opensteer's question hangs from as a sheet. */
export function quitQuestionParentOptions(title: string): BrowserWindowConstructorOptions {
  return {
    ...auxiliaryWindowOptions,
    width: 420,
    height: 1,
    frame: false,
    transparent: true,
    hasShadow: false,
    resizable: false,
    minimizable: false,
    maximizable: false,
    alwaysOnTop: true,
    title,
  };
}

/** A question whose other answer than quitting may have words of its own. */
export interface QuitQuestion extends QuitConfirmation {
  readonly cancel?: string;
}

type ParentWindow = Pick<
  BrowserWindow,
  "center" | "show" | "showInactive" | "isDestroyed" | "destroy"
>;

/**
 * Quit Opensteer's question. Parented, so macOS shows it as a sheet that waits
 * without blocking main and that the shutdown's signal can dismiss; an
 * unparented one cannot be. The parent goes with the question.
 */
export function parentedQuitQuestion(options: {
  /** Brings the app forward to ask; absent where a system prompt may have the keyboard. */
  readonly focus?: () => void;
  readonly createParent: () => ParentWindow;
  readonly showMessageBox: (
    parent: ParentWindow,
    options: MessageBoxOptions,
  ) => Promise<{ readonly response: number }>;
  /** Told once the question is showing, for a journey that dismisses it. */
  readonly shown?: () => void;
}): (question: QuitQuestion, signal: AbortSignal) => Promise<boolean> {
  return async ({ message, detail, cancel }, signal) => {
    signal.throwIfAborted();
    options.focus?.();
    const parent = options.createParent();
    try {
      parent.center();
      if (options.focus) parent.show();
      else parent.showInactive();
      const answer = options.showMessageBox(parent, {
        type: "warning",
        buttons: [menuBarWords("menubar.quit"), cancel ?? menuBarWords("common.cancel")],
        defaultId: 1,
        cancelId: 1,
        message,
        detail: menuBarPlatformText(detail, process.platform),
        signal,
      });
      options.shown?.();
      const { response } = await answer;
      signal.throwIfAborted();
      return response === 0;
    } finally {
      if (!parent.isDestroyed()) parent.destroy();
    }
  };
}
