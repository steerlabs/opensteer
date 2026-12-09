import { DeploymentAccessRefusal } from "../../connections/deployment-access-service.js";
import {
  type DeploymentAccessSnapshot,
  DeploymentAccessSnapshotSchema,
  DesktopAccessRefusedSchema,
  DesktopAddDirectRouteInputSchema,
  DesktopAddThisMacInputSchema,
  DesktopAddThisMacResultSchema,
  DesktopConnectPrivateDeploymentInputSchema,
  DesktopCreatePersonalDeploymentInputSchema,
  DesktopSelectDeploymentInputSchema,
} from "@opensteer/protocol/desktop";
import type { DesktopUiAuthority } from "../../app/app-protocol.js";
import {
  assertAuthorizedRenderer,
  type DesktopBridgeContext,
  type DesktopBridgeHandler,
  trackRenderer,
} from "../context.js";

export function handleGetDeploymentAccessSnapshot(
  context: DesktopBridgeContext,
): DesktopBridgeHandler {
  return (event, envelope) => {
    const caller = assertAuthorizedRenderer(context, event, envelope);
    trackRenderer(context.accessSenders, event.sender);
    return accessSnapshotFor(
      caller,
      DeploymentAccessSnapshotSchema.parse(context.options.access.snapshot()),
    );
  };
}

/**
 * What a window UI sees of this app's places. Opensteer's own UI sees them all;
 * a Home's own UI sees only that Home, and nothing of the account, other Homes,
 * or setting this computer up.
 */
export function accessSnapshotFor(
  caller: DesktopUiAuthority,
  snapshot: DeploymentAccessSnapshot,
): DeploymentAccessSnapshot {
  if (caller.kind === "stock") return snapshot;
  const home = caller.deploymentId;
  const selected = snapshot.selectedDeploymentId === home ? home : null;
  return {
    account: { available: snapshot.account.available, status: snapshot.account.status },
    deployments: snapshot.deployments.filter(({ id }) => id === home),
    directoryFailure: null,
    personalSetup: null,
    personalAccountLink: {
      account: null,
      deploymentId: null,
      displayName: null,
      status: "unavailable",
      unlinkStep: null,
    },
    revision: snapshot.revision,
    selectedDeploymentId: selected,
    unavailable: [],
  };
}

function accessOperation(
  context: DesktopBridgeContext,
  operation: (input: unknown) => Promise<void>,
): DesktopBridgeHandler {
  return async (event, envelope) => {
    assertAuthorizedRenderer(context, event, envelope);
    trackRenderer(context.accessSenders, event.sender);
    try {
      await operation(envelope.input);
    } catch (error) {
      // A refusal made on purpose crosses as its sentence; anything else stays a fault.
      if (error instanceof DeploymentAccessRefusal)
        return DesktopAccessRefusedSchema.parse({ refused: error.words });
      throw error;
    }
    return undefined;
  };
}

/** "Add this Mac to Opensteer": answers whether the account's Opensteer opened. */
export const handleAddThisMac =
  (context: DesktopBridgeContext): DesktopBridgeHandler =>
  async (event, envelope) => {
    assertAuthorizedRenderer(context, event, envelope);
    trackRenderer(context.accessSenders, event.sender);
    try {
      return DesktopAddThisMacResultSchema.parse(
        await context.options.access.addThisMac(
          DesktopAddThisMacInputSchema.parse(envelope.input).deploymentId,
        ),
      );
    } catch (error) {
      if (error instanceof DeploymentAccessRefusal)
        return DesktopAccessRefusedSchema.parse({ refused: error.words });
      throw error;
    }
  };

export const handleSignIn = (context: DesktopBridgeContext): DesktopBridgeHandler =>
  accessOperation(context, () => context.options.access.signIn());

export const handleReauthorize = (context: DesktopBridgeContext): DesktopBridgeHandler =>
  accessOperation(context, () => context.options.access.reauthorize());

export const handleSignOut = (context: DesktopBridgeContext): DesktopBridgeHandler =>
  accessOperation(context, async () => {
    await context.options.integrationAuthorizations?.clear();
    await context.options.access.signOut();
  });

export const handleCreatePersonalDeployment = (
  context: DesktopBridgeContext,
): DesktopBridgeHandler =>
  accessOperation(context, (input) =>
    context.options.access.createPersonalDeployment(
      DesktopCreatePersonalDeploymentInputSchema.parse(input ?? {}),
    ),
  );

export const handleLinkPersonal = (context: DesktopBridgeContext): DesktopBridgeHandler =>
  accessOperation(context, () => context.options.access.linkPersonal());

export const handleUnlinkPersonal = (context: DesktopBridgeContext): DesktopBridgeHandler =>
  accessOperation(context, () => context.options.access.unlinkPersonal());

export const handleCheckDeployments = (context: DesktopBridgeContext): DesktopBridgeHandler =>
  accessOperation(context, () => context.options.access.checkDeployments());

export const handleRefreshDirectory = (context: DesktopBridgeContext): DesktopBridgeHandler =>
  accessOperation(context, () => context.options.access.refreshDirectory());

export const handleRetry = (context: DesktopBridgeContext): DesktopBridgeHandler =>
  accessOperation(context, () => context.options.access.retry());

export const handleCancel = (context: DesktopBridgeContext): DesktopBridgeHandler =>
  accessOperation(context, () => context.options.access.cancel());

export const handleSelect = (context: DesktopBridgeContext): DesktopBridgeHandler =>
  accessOperation(context, (input) =>
    context.options.access.select(DesktopSelectDeploymentInputSchema.parse(input).deploymentId),
  );

export const handleAddDirect = (context: DesktopBridgeContext): DesktopBridgeHandler =>
  accessOperation(context, (input) =>
    context.options.access.addDirect(DesktopAddDirectRouteInputSchema.parse(input)),
  );

export const handleConnectPrivate = (context: DesktopBridgeContext): DesktopBridgeHandler =>
  accessOperation(context, (input) =>
    context.options.access.connectPrivate(DesktopConnectPrivateDeploymentInputSchema.parse(input)),
  );
