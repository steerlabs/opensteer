import {
  computerAppDefinitions,
  computerAppPlatformRequirementLabel,
  type IntegrationConnectionSummary,
} from "@opensteer/client/integrations";
import { mutationIdempotencyKey } from "@opensteer/client/host";
import type { IntegrationDefinitionSummaryView } from "@opensteer/integration-core";
import { RunnerIdSchema } from "@opensteer/core";
import { useId, useState } from "react";
import { useNavigate } from "react-router";
import { useShell } from "../app-shell.js";
import { ComputerAppPicker } from "../computer-apps/computer-app-picker.js";
import { useComputerAppData } from "../computer-apps/computer-apps-section.js";
import { deviceAppRoute } from "./device-routes.js";
import { Dialog } from "../dialog.js";
import { IntegrationIcon } from "../integration-icon.js";
import { SettingsError } from "../settings/primitives.js";
import { act, failureWords } from "../use-action.js";

export function DeviceDataSetup() {
  const { hostClient, snapshot } = useShell();
  const apps = useComputerAppData(hostClient, snapshot.machineRevision);
  const [settingUp, setSettingUp] = useState<IntegrationDefinitionSummaryView | null>(null);
  if (!apps.data && !apps.error) return null;
  const definitions = apps.data ? computerAppDefinitions(apps.data.definitions) : [];
  if (definitions.length === 0 && !apps.error) return null;
  return (
    <section className="settings-group">
      <h2 className="settings-group__title">Device data tools</h2>
      <SettingsError message={apps.error} />
      {apps.error ? (
        <button
          className="btn"
          onClick={() => void apps.reload().catch(() => undefined)}
          type="button"
        >
          Try again
        </button>
      ) : null}
      {definitions.length > 0 ? (
        <ul className="card devices-list">
          {definitions.map((definition) => (
            <li className="card__row" key={definition.id}>
              <IntegrationIcon id={definition.id} name={definition.name} />
              <span className="card__row-body">
                <span className="card__row-title">{definition.name}</span>
                <span className="card__row-detail">
                  {[computerAppPlatformRequirementLabel(definition), definition.description]
                    .filter(Boolean)
                    .join(" · ")}
                </span>
              </span>
              <button
                aria-label={`Set up ${definition.name}`}
                className="btn btn--small"
                onClick={() => setSettingUp(definition)}
                type="button"
              >
                Set up
              </button>
            </li>
          ))}
        </ul>
      ) : null}
      {settingUp && apps.data ? (
        <SetUpDeviceApp
          connections={apps.data.connections}
          definition={settingUp}
          onClose={() => setSettingUp(null)}
        />
      ) : null}
    </section>
  );
}

/** Choose the device and access; the device's own page then shows the request until it's approved. */
function SetUpDeviceApp({
  connections,
  definition,
  onClose,
}: {
  readonly connections: readonly IntegrationConnectionSummary[];
  readonly definition: IntegrationDefinitionSummaryView;
  readonly onClose: () => void;
}) {
  const { hostClient, snapshot } = useShell();
  const navigate = useNavigate();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const titleId = useId();
  return (
    <Dialog
      labelledBy={titleId}
      narrow
      onClose={onClose}
      title={<span id={titleId}>Set up {definition.name}</span>}
    >
      <div className="plugins-install">
        <div className="settings-add-hero">
          <IntegrationIcon id={definition.id} name={definition.name} size="lg" />
          <p>{definition.description}</p>
        </div>
        <SettingsError message={error} />
        <ComputerAppPicker
          busy={pending}
          connections={connections}
          definition={definition}
          machines={snapshot.machines}
          onTurnOn={({ access, runnerId }) => {
            setPending(true);
            setError(null);
            void act(
              hostClient,
              {
                label: `request ${definition.name}`,
                done: "requested",
                happened: "the setup was requested",
              },
              async () => {
                const result = await hostClient.dispatch({
                  idempotencyKey: mutationIdempotencyKey(`computer-app-setup:${definition.id}`),
                  input: {
                    access,
                    app: null,
                    definitionId: definition.id,
                    kind: "app",
                    runnerId: RunnerIdSchema.parse(runnerId),
                  },
                  type: "integration.computer.setup.request",
                });
                if (result.type !== "integration.computer.setup.request")
                  throw new Error("The setup request did not complete.");
              },
            )
              .then(() => navigate(deviceAppRoute({ definitionId: definition.id, runnerId })))
              .catch((reason: unknown) => {
                setError(failureWords(reason));
                setPending(false);
              });
          }}
        />
      </div>
    </Dialog>
  );
}
