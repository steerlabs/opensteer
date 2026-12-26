export const tabClosedDuringCommand = "the tab was closed while this ran";
export const connectionBrokeDuringCommand =
  "the connection broke while this ran; it may have happened. Look at the page before doing it again.";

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
