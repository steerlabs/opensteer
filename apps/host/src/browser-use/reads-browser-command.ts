import { readsBrowserCommand as reads } from "../../../runner/browser-harness/browser-command.mjs";
import { browserGuestModules } from "./browser-guest-source.js";

let pageFunctionSource: string | undefined;

function pageSource() {
  if (pageFunctionSource === undefined) {
    const module = browserGuestModules["page-functions.mjs"]!;
    pageFunctionSource = module.slice(module.indexOf("export function ") + 7).trimEnd();
  }
  return pageFunctionSource;
}

export function readsBrowserCommand(
  method: string,
  params?: Readonly<Record<string, unknown>>,
): boolean {
  return reads(method, params, pageSource);
}
