import { expect, it } from "vitest";
import { z } from "zod";
import { AgentGrantSchema } from "./agent-grants.js";
import { createId } from "./ids.js";
import { DeviceIdSchema } from "./devices.js";
import {
  deviceThingId,
  DeviceThingIdSchema,
  deviceThingKey,
  DeviceThingSchema,
  parseDeviceThingId,
} from "./device-thing.js";

const notes = { bundleId: "com.apple.Notes", displayName: "Notes", teamId: null };

it("names an app, a screen and a feature on a device, and reads each back", () => {
  const deviceId = DeviceIdSchema.parse(createId("device"));
  for (const thing of ["screen", "photos", deviceThingKey(notes)] as const) {
    const id = deviceThingId(deviceId, thing);
    expect(DeviceThingIdSchema.parse(id)).toBe(id);
    expect(parseDeviceThingId(id)).toEqual({ deviceId, thing });
  }
  for (const wrong of ["app:", "app:nothing\0", "camera", 3, null])
    expect(DeviceThingSchema.safeParse(wrong).success, String(wrong)).toBe(false);
});

it("describes itself as JSON Schema, as every tool that takes a grant must", () => {
  for (const schema of [DeviceThingSchema, DeviceThingIdSchema, AgentGrantSchema])
    expect(() => z.toJSONSchema(schema, { io: "input" })).not.toThrow();
});
