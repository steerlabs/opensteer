import { OpensteerError } from "@opensteer/core";
import { cronLimitReason } from "./bounds.js";
import { TriggerSourceSchema, type TriggerSource, type TriggerSourceInput } from "./models.js";

const scheduleOnlyFields = ["at", "cron", "payload", "timezone"] as const;

export function triggerSourceFromInput(input: TriggerSourceInput): TriggerSource {
  if (input.kind === "webhook" || input.kind === "watch") {
    const rejected = scheduleOnlyFields.filter((field) => input[field] !== undefined);
    if (rejected.length > 0) {
      throw badRequest(`source kind "${input.kind}" does not accept ${rejected.join(", ")}`);
    }
    return TriggerSourceSchema.parse({ kind: input.kind });
  }
  if ((input.at === undefined) === (input.cron === undefined)) {
    throw badRequest('source kind "schedule" requires exactly one of at or cron');
  }
  if (input.cron !== undefined) {
    if (input.timezone === undefined) {
      throw badRequest('source kind "schedule" with cron requires timezone as an IANA name');
    }
    const reason = cronLimitReason(input.cron.trim());
    if (reason) throw badRequest(reason);
    return TriggerSourceSchema.parse({
      kind: "schedule",
      schedule: {
        expression: input.cron,
        kind: "cron",
        ...(input.payload === undefined ? {} : { payload: input.payload }),
        timezone: input.timezone,
      },
    });
  }
  if (input.timezone !== undefined) {
    throw badRequest("source timezone applies only to a cron schedule");
  }
  return TriggerSourceSchema.parse({
    kind: "schedule",
    schedule: {
      at: input.at,
      kind: "at",
      ...(input.payload === undefined ? {} : { payload: input.payload }),
    },
  });
}

function badRequest(message: string): OpensteerError {
  return new OpensteerError({ code: "bad_request", message });
}
