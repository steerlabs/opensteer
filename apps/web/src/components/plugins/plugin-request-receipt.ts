import type { RequestReceiptEntry } from "@opensteer/client/host";

/** Older receipts may have no trustworthy device label. Keep their recorded decision. */
export function pluginReceiptOutcome(
  receipt: Pick<RequestReceiptEntry, "outcome" | "requestKind">,
): string {
  if (!receipt.requestKind?.startsWith("plugin.")) return receipt.outcome;
  if (receipt.outcome === "Allowed on Unknown device") return "Allowed";
  if (receipt.outcome === "Declined on Unknown device") return "Declined";
  return receipt.outcome;
}
