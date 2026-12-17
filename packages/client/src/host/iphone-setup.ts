import { isHostRefusal } from "./client.js";
import {
  classifyClientFailure,
  clientEndpointUnavailable,
} from "../connections/operation-error.js";
import { DesktopIphoneSetupReasonSchema } from "@opensteer/protocol/desktop";
import {
  IphoneScreenAttachResultSchema,
  type IphoneScreenAttachCommand,
  type IphoneScreenDetachCommand,
  IphoneScreenDetachResultSchema,
  type PhoneScreenAccess,
} from "@opensteer/protocol";
import type {
  DesktopIphoneSetupBridge,
  DesktopIphoneSetupStatus,
} from "@opensteer/protocol/desktop";
export interface IphoneSetupPort extends DesktopIphoneSetupBridge {
  remove(input: Parameters<DesktopIphoneSetupBridge["detach"]>[0]): Promise<{ pending: boolean }>;
  attach(input: { setupId: string; name?: string }): Promise<DesktopIphoneSetupStatus>;
}

/**
 * A new iPhone screen, or the first on the iPhone's own row, comes with agents' access in the same
 * step, so setup asks for presence once. The finish screen lowers it; an iPhone set up again keeps
 * the access it had.
 */
const setupAccess: PhoneScreenAccess = "read-write";

export function createIphoneSetupPort(
  platform: DesktopIphoneSetupBridge,
  dispatch: (command: IphoneScreenAttachCommand | IphoneScreenDetachCommand) => Promise<unknown>,
): IphoneSetupPort {
  const inFlight = new Map<string, Promise<DesktopIphoneSetupStatus>>();
  const withAccess = (command: IphoneScreenAttachCommand) =>
    command.target.kind === "existing" ? command : { ...command, screen: { access: setupAccess } };
  const orchestrate = (setupId: string, prepare: () => Promise<DesktopIphoneSetupStatus>) => {
    const previous = inFlight.get(setupId);
    if (previous) return previous;
    const work = (async () => {
      const status = await prepare();
      if (status.reason || !status.attachCommand) return status;
      let result;
      try {
        result = IphoneScreenAttachResultSchema.parse(
          await dispatch(withAccess(status.attachCommand)),
        );
      } catch (error) {
        const classified = classifyClientFailure(error);
        // Only a definite rejection may discard the pending attach. Older
        // Homes identify this particular conflict by its message.
        const mismatch =
          classified.reason === "different-phone" ||
          (error instanceof Error && error.message.startsWith("A different iPhone is connected."));
        const reason = DesktopIphoneSetupReasonSchema.safeParse(
          mismatch
            ? isHostRefusal(error) && classified.code === "conflict"
              ? "different-phone"
              : "attach-failed"
            : classified.reason === "unsupported-version"
              ? "host-version-unsupported"
              : classified.reason,
        );
        return platform.failed({
          setupId,
          reason: reason.success
            ? reason.data
            : clientEndpointUnavailable(classified)
              ? "host-offline"
              : "attach-failed",
        });
      }
      return platform.complete({ setupId, result });
    })();
    inFlight.set(setupId, work);
    void work
      .finally(() => {
        if (inFlight.get(setupId) === work) inFlight.delete(setupId);
      })
      .catch(() => undefined);
    return work;
  };
  return {
    ...platform,
    retry: ({ setupId }) => orchestrate(setupId, () => platform.retry({ setupId })),
    remove: async (input) => {
      const pending = await platform.detach(input);
      let result;
      try {
        result = IphoneScreenDetachResultSchema.parse(await dispatch(pending.command));
      } catch {
        return { pending: true };
      }
      if (result.deviceId !== input.deviceId) return { pending: true };
      await platform.completeDetach({
        deploymentId: input.deploymentId,
        idempotencyKey: pending.command.idempotencyKey,
        result,
      });
      return { pending: false };
    },
    attach: ({ setupId, name }) =>
      orchestrate(setupId, () =>
        platform.add({ setupId, ...(name === undefined ? {} : { name }) }),
      ),
  };
}
