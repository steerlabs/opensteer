import { report, telemetry, type Build, type Report } from "../protocol.ts";

// RPC can carry cycles, sparse arrays and shared objects that grow exponentially
// when serialized. Bound that work *before* walking the recursive JSON schemas.
export function boundedJson(value: unknown, limit = 4 * 1024 * 1024): void {
  const encoder = new TextEncoder();
  const tooLarge = () => {
    throw new Error("Plugin data exceeds the size or nesting limit");
  };
  function visit(item: unknown, depth: number) {
    if (depth > 64 || (limit -= 2) < 0) tooLarge();
    if (typeof item === "string") {
      if (item.length > limit) tooLarge();
      limit -= encoder.encode(JSON.stringify(item)).length;
    } else if (Array.isArray(item)) {
      if (item.length > limit / 2) tooLarge();
      for (const element of item) visit(element, depth + 1);
    } else if (item && typeof item === "object") {
      if (Object.getPrototypeOf(item) !== Object.prototype && Object.getPrototypeOf(item) !== null)
        throw new Error("Expected plain plugin data");
      for (const [key, element] of Object.entries(item)) {
        visit(key, depth + 1);
        visit(element, depth + 1);
      }
    } else if (typeof item === "function" || typeof item === "bigint" || typeof item === "symbol")
      throw new Error("Expected plain plugin data");
    else limit -= String(item).length;
    if (limit < 0) tooLarge();
  }
  visit(value, 0);
}

function boundPayloads(batch: Report["batch"]) {
  for (const update of batch?.runs ?? []) {
    if (update.payload === undefined) continue;
    const bytes = new TextEncoder().encode(JSON.stringify(update.payload)).length;
    if (bytes > 4096) update.payload = { truncated: true, bytes };
  }
}

export function checkedTelemetry(raw: unknown) {
  boundedJson(raw);
  const parsed = telemetry.safeParse(raw);
  if (!parsed.success) throw new Error("Invalid plugin telemetry");
  boundPayloads(parsed.data);
  return parsed.data;
}

export function checkedReport(raw: unknown, build: Build) {
  boundedJson(raw);
  const parsed = report.safeParse(raw);
  if (!parsed.success)
    throw new Error("Invalid plugin report at " + parsed.error.issues[0]?.path.join("."));
  const data = parsed.data;
  if (data.status.build !== build) throw new Error("Report names a different build");
  const clip = (text: string) => text.slice(0, 2000);
  const failure = data.status.failure;
  if (failure) {
    failure.message = clip(failure.message);
    failure.settings = failure.settings.map(clip);
  }
  for (const parked of data.status.parked) parked.name = clip(parked.name);
  boundPayloads(data.batch);
  return data;
}
