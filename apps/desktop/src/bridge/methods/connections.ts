import { DeploymentAccessRefusal } from "../../connections/deployment-access-service.js";
import {
  DeploymentAccessSnapshotSchema,
  DesktopAccessRefusedSchema,
  DesktopAddDirectRouteInputSchema,
  DesktopAddThisMacInputSchema,
  DesktopAddThisMacResultSchema,
  DesktopConnectPrivateDeploymentInputSchema,
  DesktopCreatePersonalDeploymentInputSchema,
  DesktopSelectDeploymentInputSchema,
  DesktopSignInInputSchema,
  DesktopSignInLinkSchema,
} from "@opensteer/protocol/desktop";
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
    assertAuthorizedRenderer(context, event, envelope);
    trackRenderer(context.accessSenders, event.sender);
    return DeploymentAccessSnapshotSchema.parse(context.options.access.snapshot());
  };
}

const refusedAnswer = ({ stands, words }: DeploymentAccessRefusal) =>
  DesktopAccessRefusedSchema.parse({ refused: words, ...(stands ? { stands } : {}) });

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
      if (error instanceof DeploymentAccessRefusal) return refusedAnswer(error);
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
      if (error instanceof DeploymentAccessRefusal) return refusedAnswer(error);
      throw error;
    }
  };

export const handleSignIn = (context: DesktopBridgeContext): DesktopBridgeHandler =>
  accessOperation(context, (input) =>
    context.options.access.signIn(DesktopSignInInputSchema.parse(input ?? {}).provider),
  );

export const handleReopenSignIn = (context: DesktopBridgeContext): DesktopBridgeHandler =>
  accessOperation(context, () => context.options.access.reopenSignIn());

/** The waiting sign-in's address, for the person to open in another browser. */
export const handleSignInLink =
  (context: DesktopBridgeContext): DesktopBridgeHandler =>
  async (event, envelope) => {
    assertAuthorizedRenderer(context, event, envelope);
    return DesktopSignInLinkSchema.parse({ url: context.options.access.signInLink() });
  };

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
