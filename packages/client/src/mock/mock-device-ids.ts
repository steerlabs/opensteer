import { DeviceIdSchema, RunnerIdSchema } from "@opensteer/core";

/** The Mac the preview's agents run on. */
export const mockMainDeviceId = DeviceIdSchema.parse("rnr_11111111-1111-4111-8111-111111111111");
/** The same Mac, by the Runner on it. */
export const mockMessagesRunnerId = RunnerIdSchema.parse(mockMainDeviceId);
/** The person's other Mac, a laptop. */
export const mockMacBookDeviceId = DeviceIdSchema.parse("rnr_33333333-3333-4333-8333-333333333333");
/** The preview's Android phone, its screen control set up over USB. */
export const mockAgentPhoneRunnerId = RunnerIdSchema.parse(
  "rnr_cccccccc-cccc-4ccc-8ccc-cccccccccccc",
);

/** Apps on the preview's main Mac. */
export const mockComputerUseApps = {
  calendar: { bundleId: "com.apple.iCal", displayName: "Calendar", teamId: null },
  notes: { bundleId: "com.apple.Notes", displayName: "Notes", teamId: null },
  numbers: { bundleId: "com.apple.iWork.Numbers", displayName: "Numbers", teamId: null },
  safari: { bundleId: "com.apple.Safari", displayName: "Safari", teamId: null },
} as const;
