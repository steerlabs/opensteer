export const browserCommandUnconfirmed =
  "The browser did not confirm the outcome. The action may have happened. Observe the page before trying again.";
export const connectionBrokeDuringCommand =
  "The connection broke while this ran. The action may have happened. Check the page before trying again.";

/** The Home and the standalone Runner must agree on which lost replies can hide a write. */
export function readsBrowserCommand(method, params, pageSource) {
  switch (method) {
    case "Browser.getVersion":
    case "Opensteer.downloads":
    case "Opensteer.readDownload":
    case "Target.getTargets":
    case "Target.getBrowserContexts":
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
      return params?.functionDeclaration === pageSource();
    }
    default:
      return false;
  }
}
