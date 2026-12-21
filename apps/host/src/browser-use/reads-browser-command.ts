import { browserGuestModules } from "./browser-guest-source.js";

let pageFunctionSource: string | undefined;

/** A lost reply and an expired script must agree on which commands could have acted. */
export function readsBrowserCommand(
  method: string,
  params?: Readonly<Record<string, unknown>>,
): boolean {
  switch (method) {
    case "Accessibility.queryAXTree":
    case "DOM.resolveNode":
    case "Runtime.getProperties":
    case "Target.getTargetInfo":
    case "Page.captureScreenshot":
    case "Page.enable":
    case "Network.enable":
      return true;
    case "Runtime.evaluate":
      return params?.expression === "document" || params?.expression === "document.readyState";
    case "Runtime.callFunctionOn": {
      const args = params?.arguments;
      if (!Array.isArray(args)) return false;
      const command = args[0];
      const data = args[1];
      if (
        !command ||
        typeof command !== "object" ||
        Object.keys(command).length !== 1 ||
        !("value" in command) ||
        typeof command.value !== "string" ||
        !["resolve", "filter", "read", "validate", "describe"].includes(command.value) ||
        !data ||
        typeof data !== "object" ||
        Object.keys(data).length !== 1 ||
        !("value" in data)
      )
        return false;
      if (pageFunctionSource === undefined) {
        const module = browserGuestModules["page-functions.mjs"]!;
        pageFunctionSource = module.slice(module.indexOf("export function ") + 7).trimEnd();
      }
      return params?.functionDeclaration === pageFunctionSource;
    }
    default:
      return false;
  }
}
