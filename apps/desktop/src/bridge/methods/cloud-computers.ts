import { DeploymentIdSchema } from "@opensteer/core";
import type { CloudComputerAccount } from "@opensteer/client/connections";
import {
  DesktopCloudComputerActInputSchema,
  type DesktopCloudComputerActResult,
  type DesktopCloudComputerReadResult,
} from "@opensteer/protocol/desktop";
import {
  assertAuthorizedRenderer,
  trackRenderer,
  type DesktopBridgeContext,
  type DesktopBridgeHandler,
} from "../context.js";

const unavailable = {
  ok: false,
  failure: {
    kind: "unavailable",
    message: "Sign-in isn’t available in this version of Opensteer.",
  },
} as const;

function account(context: DesktopBridgeContext, event: Parameters<DesktopBridgeHandler>[0]) {
  if (!context.options.isWorkspaceContents?.(event.sender))
    throw new Error("Only the application window may manage a Cloud Computer.");
  return context.options.cloudComputers ?? null;
}

/** The person's Cloud Computers, read with the Account session main holds. */
export const handleCloudComputerRead =
  (context: DesktopBridgeContext): DesktopBridgeHandler =>
  async (event, envelope): Promise<DesktopCloudComputerReadResult> => {
    assertAuthorizedRenderer(context, event, envelope);
    const client: CloudComputerAccount | null = account(context, event);
    return client ? client.read() : unavailable;
  };

/** Send the owner’s computer or workspace change to Account for approval. */
export const handleCloudComputerAct =
  (context: DesktopBridgeContext): DesktopBridgeHandler =>
  async (event, envelope): Promise<DesktopCloudComputerActResult> => {
    assertAuthorizedRenderer(context, event, envelope);
    const client = account(context, event);
    const input = DesktopCloudComputerActInputSchema.parse(envelope.input);
    return client ? client.act(input) : unavailable;
  };

export const handleHomeSleep =
  (context: DesktopBridgeContext): DesktopBridgeHandler =>
  async (event, envelope) => {
    assertAuthorizedRenderer(context, event, envelope);
    account(context, event);
    trackRenderer(context.accessSenders, event.sender);
    return context.options.homeSleep?.sleepingHomes();
  };

export const handleWakeHome =
  (context: DesktopBridgeContext): DesktopBridgeHandler =>
  async (event, envelope) => {
    assertAuthorizedRenderer(context, event, envelope);
    return account(context, event)?.wakeHome?.(DeploymentIdSchema.parse(envelope.input));
  };
