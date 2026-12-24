import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import {
  installPlugin,
  matchingSignIns,
  ownAppInstallFailure,
  pluginCatalogReader,
  pluginOwnAppRemoval,
  removePluginOwnApp,
  signInPluginsText,
  subscribePluginCatalogInvalidation,
  type PluginCatalogEntryView,
  type PluginOwnAppView,
  type PluginRequirementTarget,
  type PluginSignInView,
} from "@opensteer/client/plugins";
import { useDebouncedValue, usePagedList } from "@opensteer/client/react";
import { ActionLine } from "../action-line.js";
import { useShell } from "../app-shell.js";
import { Dialog } from "../dialog.js";
import { Icon } from "../icon.js";
import { IntegrationIcon, PluginIcon } from "../integration-icon.js";
import { restoreFocus } from "../restore-focus.js";
import { SettingsError, SettingsSearchField } from "../settings/primitives.js";
import { act, failureWords, useAction } from "../use-action.js";

const serviceId = (name: string) => name.toLocaleLowerCase().replace(/[^a-z0-9]+/gu, "-");

/** The person's own sign-in apps: seen, changed and removed here, and added before one is needed. */
export function OwnApps({
  apps,
  onChanged,
  signIns,
}: {
  readonly apps: readonly PluginOwnAppView[];
  readonly onChanged: () => void;
  readonly signIns: readonly PluginSignInView[];
}) {
  const { openPluginConnect } = useShell();
  const [adding, setAdding] = useState(false);
  const [removing, setRemoving] = useState<PluginOwnAppView | null>(null);
  // The service chosen goes with its list, and an app with its row: the keyboard goes on from Add.
  const add = useRef<HTMLButtonElement>(null);
  const held = useRef<Element>(null);
  const goOn = () => restoreFocus(null, () => add.current);
  useLayoutEffect(() => {
    if (held.current?.isConnected === false) goOn();
  }, [apps]);
  const setUp = (target: PluginRequirementTarget) => {
    setAdding(false);
    openPluginConnect({ target, purpose: "own-app", onChanged, onClosed: goOn });
  };
  return (
    <section
      className="settings-group own-apps"
      onFocus={(event) => {
        held.current = event.target;
      }}
    >
      <h2 className="settings-group__title">Your own apps</h2>
      <p className="settings-footnote">Sign in with these instead of Opensteer's.</p>
      {apps.length ? (
        <div className="card" role="list">
          {apps.map((app) => {
            // The codes are pasted through a plugin that signs in there; with none left, only
            // removing the app makes sense.
            const { target } = app;
            return (
              <div className="card__row plugin-account" key={app.id} role="listitem">
                <IntegrationIcon id={serviceId(app.service.name)} name={app.service.name} />
                <span className="card__row-body">
                  <span className="card__row-title">{app.service.name}</span>
                  <span className="card__row-detail own-apps__id" title={app.clientId}>
                    {app.clientId}
                  </span>
                </span>
                {target ? (
                  <button
                    aria-label={`Replace the codes of your ${app.service.name} app`}
                    className="btn btn--small btn--ghost"
                    onClick={() => setUp(target)}
                    type="button"
                  >
                    Replace codes
                  </button>
                ) : null}
                <button
                  aria-label={`Remove your ${app.service.name} app`}
                  className="btn btn--small btn--ghost"
                  onClick={() => setRemoving(app)}
                  type="button"
                >
                  Remove
                </button>
              </div>
            );
          })}
        </div>
      ) : null}
      <button className="btn own-apps__add" onClick={() => setAdding(true)} ref={add} type="button">
        <Icon name="plus" />
        Add an app
      </button>
      {adding ? (
        <ChooseService
          apps={apps}
          onChoose={setUp}
          onClose={() => setAdding(false)}
          signIns={signIns}
        />
      ) : null}
      {removing ? (
        <RemoveOwnApp
          app={removing}
          onClose={() => setRemoving(null)}
          onRemoved={() => {
            setRemoving(null);
            onChanged();
            goOn();
          }}
        />
      ) : null}
    </section>
  );
}

const isSameTarget = (a: PluginRequirementTarget, b: PluginRequirementTarget) =>
  a.pluginId === b.pluginId && a.requirement === b.requirement && a.scope === b.scope;

/** Which service to add an app for: those of the plugins installed, then any in the catalog. */
function ChooseService({
  apps,
  onChoose,
  onClose,
  signIns,
}: {
  readonly apps: readonly PluginOwnAppView[];
  readonly onChoose: (target: PluginRequirementTarget) => void;
  readonly onClose: () => void;
  readonly signIns: readonly PluginSignInView[];
}) {
  const titleId = useId();
  const [query, setQuery] = useState("");
  const installed = matchingSignIns(signIns, query);
  return (
    <Dialog
      labelledBy={titleId}
      narrow
      onClose={onClose}
      title={<span id={titleId}>Which service?</span>}
    >
      <SettingsSearchField autoFocus label="Search services" onChange={setQuery} value={query} />
      {installed.length ? (
        <section className="own-apps__group">
          <h3>Your plugins</h3>
          <div className="card">
            {installed.map((signIn) => (
              <button
                className="card__row plugins-link-row"
                key={`${signIn.target.pluginId}:${signIn.target.requirement}`}
                onClick={() => onChoose(signIn.target)}
                type="button"
              >
                <IntegrationIcon id={serviceId(signIn.service.name)} name={signIn.service.name} />
                <span className="card__row-body">
                  <span className="card__row-title">{signIn.service.name}</span>
                  {signInPluginsText(signIn) ? (
                    <span className="card__row-detail">{signInPluginsText(signIn)}</span>
                  ) : null}
                </span>
                {apps.some(({ target }) => target && isSameTarget(target, signIn.target)) ? (
                  <span className="chip chip--ok">Added</span>
                ) : null}
                <Icon name="chevron-right" />
              </button>
            ))}
          </div>
        </section>
      ) : null}
      <CatalogServices
        nothingInstalled={installed.length === 0}
        onChoose={onChoose}
        query={query.trim()}
      />
    </Dialog>
  );
}

/** Services of plugins not installed yet: the plugin comes first, then its app. */
function CatalogServices({
  nothingInstalled,
  onChoose,
  query,
}: {
  readonly nothingInstalled: boolean;
  readonly onChoose: (target: PluginRequirementTarget) => void;
  readonly query: string;
}) {
  const { hostClient } = useShell();
  const search = useDebouncedValue(query);
  const list = usePagedList(
    search ? pluginCatalogReader(hostClient, search) : null,
    `own-app-catalog:${search}`,
    hostClient,
    subscribePluginCatalogInvalidation(hostClient),
  );
  const [installing, setInstalling] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const entries = search
    ? list.items
        .filter(({ auth, pluginId }) => !pluginId && auth.some(({ kind }) => kind === "oauth2"))
        .slice(0, 6)
    : [];
  if (!query)
    return nothingInstalled ? (
      <p className="settings-footnote">Search for a service to add your app for it.</p>
    ) : null;
  const install = (entry: PluginCatalogEntryView) => {
    setInstalling(entry.id);
    setError(null);
    void act(
      hostClient,
      { label: "install this plugin", done: "installed", happened: "the plugin was installed" },
      () => installPlugin(hostClient, { kind: "catalog", catalogId: entry.id }),
    )
      .then((result) => {
        if (result.status !== "installed") setError(ownAppInstallFailure(entry));
        else if (result.needs) onChoose(result.needs);
      })
      .catch((reason: unknown) => setError(failureWords(reason)))
      .finally(() => setInstalling(null));
  };
  return (
    <>
      {entries.length ? (
        <section className="own-apps__group">
          <h3>Not installed yet</h3>
          <div className="card">
            {entries.map((entry) => (
              <div className="card__row" key={entry.id}>
                <PluginIcon iconRef={entry.iconRef} id={entry.id} name={entry.name} />
                <span className="card__row-body">
                  <span className="card__row-title">{entry.name}</span>
                </span>
                <button
                  aria-label={`Install ${entry.name} and add your app`}
                  className="btn btn--small"
                  disabled={installing !== null}
                  onClick={() => install(entry)}
                  type="button"
                >
                  {installing === entry.id ? "Installing…" : "Install"}
                </button>
              </div>
            ))}
          </div>
        </section>
      ) : nothingInstalled && !list.loading && search === query ? (
        <p className="settings-footnote" role="status">
          Nothing matches “{query}”.
        </p>
      ) : null}
      <SettingsError message={error} />
    </>
  );
}

function RemoveOwnApp({
  app,
  onClose,
  onRemoved,
}: {
  readonly app: PluginOwnAppView;
  readonly onClose: () => void;
  readonly onRemoved: () => void;
}) {
  const { hostClient } = useShell();
  const titleId = useId();
  const action = useAction(
    hostClient,
    {
      label: "remove your app",
      done: "removed",
      happened: "your app was removed",
      execute: () => removePluginOwnApp(hostClient, app.id),
    },
    `remove-own-app:${app.id}`,
  );
  const { outcome, running } = action;
  useEffect(() => {
    if (outcome?.kind === "confirmed") onRemoved();
  }, [outcome, onRemoved]);
  const text = pluginOwnAppRemoval(app);
  return (
    <Dialog
      footer={
        <>
          <button className="btn btn--ghost" disabled={running} onClick={onClose} type="button">
            Cancel
          </button>
          <button
            className="btn btn--danger"
            disabled={running}
            onClick={() => void action.run(undefined)}
            type="button"
          >
            {running ? "Removing…" : text.confirm}
          </button>
        </>
      }
      labelledBy={titleId}
      narrow
      onClose={onClose}
      title={<span id={titleId}>{text.title}</span>}
    >
      <p>{text.message}</p>
      {action.line ? <ActionLine line={action.line} wrap /> : null}
    </Dialog>
  );
}
