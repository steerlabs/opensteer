import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  TelemetryBatchRequestSchema,
  TelemetryConnectedAgentKindSchema,
  TelemetryDeviceKindSchema,
  TelemetryErrorComponentSchema,
  TelemetryEventPayloadSchema,
  TelemetryFeatureSchema,
  TelemetryOnboardingActionSchema,
  TelemetryOnboardingStepSchema,
  TelemetryPhoneModeSchema,
  TelemetryReleaseChannelSchema,
  TelemetryRunOutcomeSchema,
  TelemetryUpdateActionSchema,
  telemetryEventNames,
  telemetryEventsPath,
  telemetryRetentionDays,
} from "../packages/control-plane-protocol/src/telemetry.js";

const repositoryRoot = fileURLToPath(new URL("../", import.meta.url));
const telemetryDocPath = path.join(repositoryRoot, "docs/telemetry.md");
const telemetryDoc = readFileSync(telemetryDocPath, "utf8");

function parseEventTable(markdown: string): Map<string, string> {
  const section = /## Complete list of events\s+([\s\S]*?)(?:\n## |\s*$)/u.exec(markdown);
  expect(
    section,
    "docs/telemetry.md must have a '## Complete list of events' section",
  ).not.toBeNull();
  const rows = new Map<string, string>();
  for (const line of section![1]!.split("\n")) {
    const match = /^\|\s*`([a-z0-9_]+)`\s*\|\s*((?:\\.|[^|])+)\|/u.exec(line);
    if (!match) continue;
    rows.set(match[1]!, match[2]!.replaceAll("\\|", "|").trim());
  }
  return rows;
}

describe("docs/telemetry.md stays pinned to packages/control-plane-protocol/src/telemetry.ts", () => {
  it("lists every event in telemetryEventNames with no missing or extra events", () => {
    const rows = parseEventTable(telemetryDoc);
    expect([...rows.keys()]).toEqual([...telemetryEventNames]);
  });

  it("documents every property key of every telemetry event payload", () => {
    const rows = parseEventTable(telemetryDoc);
    for (const option of TelemetryEventPayloadSchema.options) {
      const eventName = option.shape.name.value;
      const propertiesCell = rows.get(eventName);
      expect(propertiesCell, `missing table row for ${eventName}`).toBeDefined();
      const keys = Object.keys(option.shape.properties.shape);
      if (keys.length === 0) {
        expect(propertiesCell).toContain("none");
      } else {
        for (const key of keys) {
          expect(propertiesCell, `${eventName} row missing property ${key}`).toContain(
            `\`${key}\``,
          );
        }
      }
    }
  });

  it("documents every closed enum value listed in the event table", () => {
    const rows = parseEventTable(telemetryDoc);
    const enumChecks: ReadonlyArray<readonly [string, readonly string[]]> = [
      ["onboarding_step", TelemetryOnboardingStepSchema.options],
      ["onboarding_step", TelemetryOnboardingActionSchema.options],
      ["onboarding_finished", TelemetryPhoneModeSchema.options],
      ["device_linked", TelemetryDeviceKindSchema.options],
      ["connected_agent_linked", TelemetryConnectedAgentKindSchema.options],
      ["run_finished", TelemetryRunOutcomeSchema.options],
      ["feature_used", TelemetryFeatureSchema.options],
      ["runtime_error", TelemetryErrorComponentSchema.options],
      ["update_event", TelemetryUpdateActionSchema.options],
      ["update_event", TelemetryReleaseChannelSchema.options],
    ];
    for (const [eventName, values] of enumChecks) {
      const cell = rows.get(eventName)!;
      for (const value of values) {
        expect(cell, `${eventName} row missing enum value '${value}'`).toContain(`\`${value}\``);
      }
    }
  });

  it("matches the ingest path, retention window, valid example batch, and linked source files", () => {
    expect(telemetryDoc).toContain(telemetryEventsPath);
    expect(telemetryDoc).toContain(`${telemetryRetentionDays} days`);

    const jsonBlock = /```json\n([\s\S]*?)\n```/u.exec(telemetryDoc);
    expect(jsonBlock, "docs/telemetry.md must include an example JSON payload").not.toBeNull();
    expect(() => TelemetryBatchRequestSchema.parse(JSON.parse(jsonBlock![1]!))).not.toThrow();

    for (const match of telemetryDoc.matchAll(/\]\((\.\.\/[^)#]+)\)/gu)) {
      const target = path.resolve(path.dirname(telemetryDocPath), match[1]!);
      expect(existsSync(target), `broken link in docs/telemetry.md: ${match[1]}`).toBe(true);
    }
  });
});
