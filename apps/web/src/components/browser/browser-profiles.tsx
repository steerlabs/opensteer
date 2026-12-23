import { presentFailure } from "../use-action.js";
import { InlineFailure } from "../notice.js";

export type BrowserActionRunner = (action: () => Promise<void>) => Promise<boolean>;

export async function runBrowserAction(
  action: () => Promise<void>,
  showError: (message: string) => void,
): Promise<boolean> {
  try {
    await action();
    return true;
  } catch (error) {
    showError(presentFailure(error, "complete that action"));
    return false;
  }
}

export function BrowserActionAlert({ message }: { message: string | null }) {
  return <InlineFailure>{message}</InlineFailure>;
}
