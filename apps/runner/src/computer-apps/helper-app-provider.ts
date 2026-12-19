import { getDeviceDefinition } from "@opensteer/integration-catalog/devices";
import { parseComputerAppConfig } from "@opensteer/integration-core/computer-app";
import {
  computerUseDataApps,
  type ComputerUseDataAppId,
  type ComputerUseDataGrant,
} from "@opensteer/protocol";
import { ComputerUseBridgeError } from "./computer-use-bridge-client.js";
import type { ComputerUseHandler } from "./computer-use-handler.js";
import { type ComputerAppOperationInspection, type ComputerAppProvider } from "./provider.js";

/** What an app the helper serves needs of this Mac's desktop bridge. */
export type HelperDataPort = Pick<ComputerUseHandler, "dataGrants">;

/**
 * The sentence for each grant a person has to allow. Like every provider
 * sentence it describes the app and nothing else: the Host names the computer.
 * Each names the app macOS lists, because the person has two Opensteer apps in
 * those lists and only the helper is the answer; it matches the helper's own.
 */
const grantSentences: Readonly<Record<ComputerUseDataGrant, string>> = {
  automation: "Sending in Messages needs macOS Automation permission for Opensteer Apple Data.",
  calendars: "Calendar needs macOS full access to calendars for Opensteer Apple Data.",
  contacts: "Reading Contacts needs macOS access to Contacts for Opensteer Apple Data.",
  "full-disk-access": "Reading Messages needs macOS Full Disk Access for Opensteer Apple Data.",
  reminders: "Reminders needs macOS full access to reminders for Opensteer Apple Data.",
};

/**
 * One app served by the signed helper rather than by this Runner.
 *
 * The helper holds the macOS grants — Contacts, Calendars, Reminders, its own
 * Full Disk Access and Automation for Messages — so that no process an agent
 * can start holds them. This Runner reports each operation's readiness from the
 * grant its effect needs; the calls themselves reach the helper through MCP
 * (`plugins.mcp`), never through `invoke`. A grant macOS cannot report yet
 * reads as ready, because the helper settles it, without asking, before it
 * acts. On a Mac without the desktop app there is no helper, and the app says
 * so rather than reading anything another way.
 */
export function createHelperAppProvider(
  definitionId: ComputerUseDataAppId,
  helper: HelperDataPort | null,
): ComputerAppProvider {
  const definition = getDeviceDefinition(definitionId);
  if (!definition) throw new Error(`The catalog has no ${definitionId}`);
  const operations = parseComputerAppConfig(definition).operations;
  const grants = computerUseDataApps[definitionId];
  const desktopMissing = `${definition.name} needs the Opensteer desktop app.`;
  const every = (
    inspection: Omit<ComputerAppOperationInspection, "operation">,
  ): readonly ComputerAppOperationInspection[] =>
    operations.map(({ name }) => ({ operation: name, ...inspection }));

  return {
    definitionId,
    platforms: ["darwin"],

    async inspect() {
      if (!helper) return every({ detail: desktopMissing, remedy: null, state: "unavailable" });
      let states;
      try {
        states = await helper.dataGrants();
      } catch (error) {
        return every({
          detail:
            error instanceof ComputerUseBridgeError
              ? error.message
              : `${definition.name} could not be checked.`,
          remedy: null,
          state: "unavailable",
        });
      }
      return operations.map(({ effect, name }) => {
        const grant = grants[effect].find(
          (grant) => states[grant] !== "granted" && states[grant] !== "unknown",
        );
        return grant === undefined
          ? {
              detail: effect === "read" ? "Ready to read" : "Ready",
              operation: name,
              remedy: null,
              state: "ready" as const,
            }
          : {
              detail: grantSentences[grant],
              operation: name,
              remedy: grant,
              state: "permission-required" as const,
            };
      });
    },
  };
}
