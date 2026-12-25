import { Fragment, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Link, useNavigate, useSearchParams } from "react-router";
import { pluginNoPageReason, pluginOffReason } from "@opensteer/shared/appFrame";
import { PluginRules } from "../access/plugins.js";
import { accessPath, useAccessSave } from "../access/editor.js";
import { act, failureWords, readWords } from "../use-action.js";
import {
  activatePluginVersion,
  configurePluginSchedule,
  pluginAccountDetail,
  pluginAuthorText,
  pluginBackgroundNotice,
  pluginEngineRefusal,
  pluginInputContent,
  pluginInputForm,
  pluginScheduleSkipped,
  pluginScheduleText,
  pluginScheduledRunLabel,
  pluginWebhookSetupCompletion,
  pluginWebhookSetupForm,
  pluginWebhookStatusText,
  pluginWorkflowRunLabel,
  pluginWorkflowRunLive,
  pluginSkillsReader,
  pluginVersionsReader,
  readPluginWebhookSetup,
  removePlugin,
  removePluginWebhook,
  completePluginWebhookSetup,
  confirmPluginWebhookRemoval,
  startPluginWorkflow,
  stopPluginWorkflow,
  unlinkPluginAccount,
  pluginRemoval,
  pluginVersionView,
  pluginView,
  updatePlugin,
  type InstalledPluginView,
  type PluginNeed,
  type PluginRequirementTarget,
} from "@opensteer/client/plugins";
import { companyPath } from "@opensteer/protocol";
import { companyKeeps, fromCompany, mutationIdempotencyKey } from "@opensteer/client/host";
import {
  useAppView,
  usePlugin,
  usePluginScheduleRuns,
  usePluginSection,
  usePluginWorkflowRuns,
} from "@opensteer/client/react";
import { AppFrame, AppLoading, AppLoadFailure, useAppTheme } from "../apps/app-frame.js";
import { useShell } from "../app-shell.js";
import { TurnOnButton } from "../devices/device-permissions.js";
import { CopyBlock } from "../copy-block.js";
import { ConfirmDialog, Dialog } from "../dialog.js";
import { Icon } from "../icon.js";
import { PluginIcon } from "../integration-icon.js";
import { LoadingRows } from "../loading-rows.js";
import { restoreFocus } from "../restore-focus.js";
import {
  SectionHeader,
  SettingsError,
  SettingsRow,
  SettingsSwitch,
  formatWhen,
} from "../settings/primitives.js";
import { useSettingsRead } from "../settings/use-settings-read.js";
import { PluginSharing } from "./plugin-sharing.js";
import { PluginServer, pluginPlaceId } from "./plugin-server.js";
import { RenamePlugin } from "./rename-plugin.js";
import { PluginFormFields } from "./plugin-form-fields.js";
import { AccountEditButton } from "./plugin-accounts.js";
import { EngineNotice, pluginsPath, usePluginEngine, usePluginView } from "./plugins-area.js";
import { InlineFailure, Notice } from "../notice.js";
import { feedbackActions } from "@opensteer/client/feedback";

/** Runs a person's action once at a time, with its failure shown where they acted. */
function usePluginAction() {
  const { hostClient } = useShell();
  const [pending, setPending] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const run = (key: string, action: () => Promise<unknown>) => {
    if (pending) return;
    setPending(key);
    setError(null);
    void act(hostClient, { label: "change this", done: "changed" }, action)
      .catch((reason: unknown) => setError(failureWords(reason)))
      .finally(() => setPending(null));
  };
  return { pending, error, run };
}

export function PluginPage({ pluginId }: { readonly pluginId: string }) {
  const { hostClient } = useShell();
  const { plugin: data, error, retry } = usePlugin(hostClient, pluginId);
  const scheduled = usePluginScheduleRuns(hostClient, pluginId);
  const runs = usePluginWorkflowRuns(hostClient, pluginId);
  const schedules =
    data?.schedules.length ||
    scheduled.pending.length ||
    scheduled.recent.length ||
    scheduled.error ? (
      <SchedulesSection pluginId={pluginId} data={data} runs={scheduled} />
    ) : null;
  const refused = data ? null : pluginEngineRefusal(error);
  const engine = usePluginEngine(refused);
  return (
    <div className="plugins-area plugin-page">
      <PluginBack />
      <EngineNotice engine={data ? null : engine} />
      <SettingsError message={!refused ? readWords(error) : null} />
      {data ? (
        <PluginContent data={data} reload={retry} runs={runs} schedules={schedules} />
      ) : !error ? (
        <LoadingRows label="Loading plugin" rows={4} />
      ) : null}
      {error ? (
        <button className="btn" onClick={retry} type="button">
          Try again
        </button>
      ) : null}
      {!data && schedules}
    </div>
  );
}

/** Back to the list as it was opened: every plugin, or those on one computer. */
function PluginBack() {
  const [search] = useSearchParams();
  const deviceId = search.get("device");
  return (
    <Link
      className="plugins-back"
      to={deviceId ? accessPath({ page: "plugins", deviceId }) : pluginsPath}
    >
      <Icon name="arrow-left" />
      Plugins
    </Link>
  );
}

type WorkflowRuns = ReturnType<typeof usePluginWorkflowRuns>;

/** What it is, whether it works, what it needs, what agents may do with it, and how it goes. */
function PluginContent({
  data,
  reload,
  runs,
  schedules,
}: {
  readonly data: InstalledPluginView;
  readonly reload: () => void;
  readonly runs: WorkflowRuns;
  readonly schedules: React.ReactNode;
}) {
  const { hostClient, snapshot } = useShell();
  const { plugin } = data;
  const given = fromCompany(snapshot.company, plugin);
  const [params] = useSearchParams();
  const view = usePluginView(plugin);
  const access = useMemo(() => ({ devices: [], plugins: [data.access] }), [data.access]);
  const editor = useAccessSave(hostClient, access, false, reload)!;
  const [pageOpen, setPageOpen] = useState(false);
  // What it needs goes once the person did it, and the button they pressed with it: the keyboard
  // goes on from the next thing it needs, else from the line that says how it is now.
  const facts = useRef<HTMLParagraphElement>(null);
  const needed = useRef<HTMLElement>(null);
  const answered = useRef(false);
  const goOn = () =>
    restoreFocus(null, () => needed.current?.querySelector("button") ?? facts.current);
  const needs = view.needs.map(({ key }) => key).join(" ");
  useLayoutEffect(() => {
    if (!answered.current) return;
    answered.current = false;
    goOn();
  }, [needs]);
  return (
    <>
      <div className="settings-add-hero">
        <PluginIcon iconRef={plugin.iconRef} id={view.icon} name={plugin.name} size="lg" />
        <SectionHeader
          title={view.title}
          lead={view.description}
          action={
            plugin.company ? null : (
              <RenamePlugin key={plugin.name} plugin={plugin} reload={reload} />
            )
          }
        />
      </div>
      <p className="plugin-page__facts" ref={facts} tabIndex={-1}>
        <span className={`plugins-status plugins-status--${view.state.tone}`} role="status">
          <span aria-hidden className="plugins-status__dot" />
          {view.state.label}
        </span>
        {given ? <Link to={companyPath}>{given}</Link> : null}
        {(given ? view.facts.slice(1) : view.facts).map((fact) => (
          <span key={fact}>{fact}</span>
        ))}
      </p>
      {view.note ? (
        <p className="settings-footnote" role="status">
          {view.note}
        </p>
      ) : null}
      {view.needs.length ? (
        <NeedsCard
          card={needed}
          data={data}
          needs={view.needs}
          onAnswer={() => (answered.current = true)}
          onClosed={goOn}
          reload={reload}
        />
      ) : null}
      {pluginBackgroundNotice(data) ? (
        <Notice live tone="caution">
          {pluginBackgroundNotice(data)}
        </Notice>
      ) : null}
      {data.importWarnings?.length ? (
        <Notice tone="caution">
          <p>Some operations were left out of this import.</p>
          <ul>
            {data.importWarnings.map((warning, index) => (
              <li key={index}>{warning}</li>
            ))}
          </ul>
        </Notice>
      ) : null}
      {data.page ? (
        <div className="plugin-page__open">
          <button
            className="btn"
            disabled={Boolean(data.page.unavailable)}
            onClick={() => setPageOpen(true)}
            type="button"
          >
            <Icon name="globe" />
            Open page
          </button>
          {data.page.unavailable ? (
            <span className="settings-footnote">{data.page.unavailable}</span>
          ) : null}
        </div>
      ) : null}
      {pageOpen && data.page && !data.page.unavailable ? (
        <PluginPageView
          pluginId={data.page.reference.pluginId}
          title={plugin.name}
          onClose={() => setPageOpen(false)}
        />
      ) : null}
      <SettingsError message={editor.error} />
      <PluginRules
        editor={editor}
        initial={params.get("device") ?? params.get("account")}
        plugin={editor.view.plugins[0]!}
      />
      <AccountsSection data={data} reload={reload} />
      {plugin.server ? (
        <PluginServer plugin={plugin} server={plugin.server} reload={reload} />
      ) : null}
      {schedules}
      {data.workflows?.length || runs.visible.length || runs.error ? (
        <WorkflowsSection data={data} runs={runs} />
      ) : null}
      {data.webhooks.length ? <WebhooksSection data={data} reload={reload} /> : null}
      {data.share || data.hosted ? <PluginSharing data={data} reload={reload} /> : null}
      <SkillsSection data={data} />
      {plugin.company ? (
        <p className="settings-footnote">{companyKeeps(snapshot.company, plugin)}</p>
      ) : (
        <VersionsSection data={data} reload={reload} />
      )}
      {plugin.company?.required ? null : <RemoveSection data={data} />}
    </>
  );
}

/** What only the person can do for it, each with the one button that does it. */
function NeedsCard({
  card,
  data,
  needs,
  onAnswer,
  onClosed,
  reload,
}: {
  readonly card: React.Ref<HTMLElement>;
  readonly data: InstalledPluginView;
  readonly needs: readonly PluginNeed[];
  /** Something in it, or in what it opened, was pressed. */
  readonly onAnswer: () => void;
  /** The window it opened to connect an account went. */
  readonly onClosed: () => void;
  readonly reload: () => void;
}) {
  const { hostClient, openPluginConnect } = useShell();
  const action = usePluginAction();
  const connect = (target: PluginRequirementTarget) =>
    openPluginConnect({ target, onChanged: reload, onClosed });
  const pluginId = data.plugin.id;
  const button = ({ action: need, key }: PluginNeed) => {
    if (!need) return null;
    if (need.kind === "permissions")
      return (
        <TurnOnButton
          className="btn btn--small btn--primary"
          name={data.plugin.name}
          permissions={need.permissions}
          plugin={need.app.bundleId}
        />
      );
    return (
      <button
        aria-disabled={action.pending !== null}
        className="btn btn--small btn--primary"
        onClick={() => {
          if (action.pending !== null) return;
          if (need.kind === "account") connect(need.target);
          else if (need.kind === "computer") document.getElementById(pluginPlaceId)?.focus();
          else if (need.kind === "update")
            action.run(key, async () => {
              const signIn = await updatePlugin(hostClient, pluginId);
              reload();
              if (signIn) connect(signIn);
            });
          else
            action.run(key, () =>
              hostClient
                .dispatch({
                  type: "plugins.server.start",
                  idempotencyKey: mutationIdempotencyKey(`${key}:${pluginId}`),
                  pluginId,
                  deviceId: need.deviceId,
                })
                .then(reload),
            );
        }}
        type="button"
      >
        {need.kind === "update" && action.pending === key ? "Updating…" : need.label}
      </button>
    );
  };
  return (
    <section aria-label="What it needs" className="settings-group" onClick={onAnswer} ref={card}>
      <div className="card plugin-page__needs">
        {needs.map((need) => (
          <SettingsRow
            action={button(need)}
            detail={need.detail ?? undefined}
            key={need.key}
            title={need.title}
          />
        ))}
      </div>
      <SettingsError message={action.error} />
    </section>
  );
}

export function PluginPageView({
  pluginId,
  title,
  onClose,
}: {
  readonly pluginId: string;
  readonly title: string;
  readonly onClose: () => void;
}) {
  const { hostClient } = useShell();
  const theme = useAppTheme();
  const { view, failed, reason, retry, reopen } = useAppView(hostClient, pluginId, theme);
  const unavailable =
    reason === pluginOffReason
      ? "Set this plugin to Allow to open its page."
      : reason === pluginNoPageReason
        ? "This plugin has no page now."
        : null;
  return (
    <Dialog title={title} wide onClose={onClose}>
      {view ? (
        <AppFrame
          key={view.url}
          title={title}
          url={view.url}
          theme={theme}
          retry={retry}
          reopen={reopen}
          workspaceLinks={false}
        />
      ) : unavailable ? (
        <p className="app-frame__status" role="status">
          {unavailable}
        </p>
      ) : failed ? (
        <AppLoadFailure retry={retry} />
      ) : (
        <AppLoading />
      )}
    </Dialog>
  );
}

function AccountsSection({
  data,
  reload,
}: {
  readonly data: InstalledPluginView;
  readonly reload: () => void;
}) {
  const { hostClient, openPluginConnect } = useShell();
  const action = usePluginAction();
  // The Home links no account to one it lets nothing of run.
  const { refused } = data.plugin;
  // One the plugin can't work without is what it needs, said above.
  const shown = data.requirements.filter(
    ({ links, readiness }) => links.length > 0 || (readiness === "usable" && !refused),
  );
  if (!shown.length) return null;
  return (
    <section className="settings-group">
      <h2 className="settings-group__title">Connected accounts</h2>
      <div className="card">
        {shown.map((requirement) => {
          const target = {
            pluginId: data.plugin.id,
            requirement: requirement.name,
            scope: requirement.scope,
          };
          const many = requirement.cardinality === "many";
          const connect = () => openPluginConnect({ target, onChanged: reload });
          return (
            <Fragment key={`${requirement.scope}:${requirement.name}`}>
              {requirement.links.map(({ account }) => (
                <SettingsRow
                  // Changed to another account it is the same row, so Change keeps the keyboard.
                  key={many ? account.id : "account"}
                  title={account.label}
                  detail={[requirement.providerName, pluginAccountDetail(account)]
                    .filter(Boolean)
                    .join(" · ")}
                  action={
                    <>
                      <AccountEditButton
                        account={account}
                        onSaved={reload}
                        disabled={action.pending !== null}
                      />
                      {many || refused ? null : (
                        <button
                          aria-label={`Change ${account.label}`}
                          className="btn btn--small btn--ghost"
                          onClick={connect}
                          type="button"
                        >
                          Change
                        </button>
                      )}
                      <button
                        aria-label={`Unlink ${account.label}`}
                        className="btn btn--small btn--ghost"
                        disabled={action.pending !== null}
                        onClick={() =>
                          action.run(`unlink:${account.id}`, () =>
                            unlinkPluginAccount(hostClient, target, account.id),
                          )
                        }
                        type="button"
                      >
                        {action.pending === `unlink:${account.id}` ? "Unlinking…" : "Unlink"}
                      </button>
                    </>
                  }
                />
              ))}
              {many && !refused ? (
                <button
                  className="card__row plugins-link-row"
                  disabled={!requirement.consent}
                  onClick={connect}
                  type="button"
                >
                  <span className="card__row-body">
                    <span className="card__row-title">
                      {requirement.links.length
                        ? `Add another ${requirement.providerName} account`
                        : `Connect ${requirement.providerName}`}
                    </span>
                  </span>
                  <Icon name="plus" />
                </button>
              ) : null}
            </Fragment>
          );
        })}
      </div>
      <SettingsError message={action.error} />
    </section>
  );
}

/** "Show all" for a section the detail sends the first few of, with the Host's further pages. */
function SectionPages({
  label,
  noun,
  section,
}: {
  readonly label: string;
  readonly noun: string;
  readonly section: ReturnType<typeof usePluginSection<unknown>>;
}) {
  if (!section.expandable) return null;
  return (
    <>
      {section.error ? (
        <div className="card__row">
          <span className="card__row-body">
            <span className="card__row-detail">
              {readWords({ ...section.error, resource: noun })}
            </span>
          </span>
          <button className="btn btn--small" onClick={section.retry} type="button">
            Try again
          </button>
        </div>
      ) : null}
      {section.more ? (
        <button
          className="card__row plugins-link-row"
          disabled={section.loadingMore}
          onClick={section.more}
          type="button"
        >
          <span className="card__row-body">
            <span className="card__row-title">
              {section.loadingMore ? "Loading…" : `Show more ${noun}`}
            </span>
          </span>
        </button>
      ) : null}
      <button
        className="card__row plugins-link-row"
        disabled={section.loading}
        onClick={section.toggle}
        type="button"
      >
        <span className="card__row-body">
          <span className="card__row-title">
            {section.loading ? "Loading…" : section.all ? "Show fewer" : label}
          </span>
        </span>
      </button>
    </>
  );
}

function SkillsSection({ data }: { readonly data: InstalledPluginView }) {
  const { hostClient } = useShell();
  const { id, version } = data.plugin;
  const skills = usePluginSection(
    data.skills ?? [],
    data.skillCount,
    pluginSkillsReader(hostClient, id),
    `skills:${id}:${version}`,
    hostClient,
  );
  if (!data.skills?.length) return null;
  return (
    <section className="settings-group">
      <h2 className="settings-group__title">Skills</h2>
      <div className="card">
        {skills.items.map((skill) => (
          <SettingsRow
            key={skill.name}
            title={skill.name}
            detail={skill.description || undefined}
          />
        ))}
        <SectionPages label={`Show all ${data.skillCount} skills`} noun="skills" section={skills} />
      </div>
    </section>
  );
}

function SchedulesSection({
  data,
  pluginId,
  runs,
}: {
  readonly data: InstalledPluginView | null;
  readonly pluginId: string;
  readonly runs: ReturnType<typeof usePluginScheduleRuns>;
}) {
  const { hostClient } = useShell();
  const action = usePluginAction();
  return (
    <section className="settings-group">
      <h2 className="settings-group__title">Schedules</h2>
      {data?.schedules.length ? (
        <div className="card">
          {data.schedules.map((schedule) => {
            const settings = schedule.settings;
            const enabled = settings?.enabled ?? false;
            return (
              <div className="plugin-schedule" key={schedule.name}>
                <SettingsRow
                  title={schedule.name}
                  detail={[
                    pluginScheduleText(schedule.timing),
                    enabled && settings?.nextAt ? `next ${formatWhen(settings.nextAt)}` : null,
                    settings?.running ? "running now" : null,
                    pluginScheduleSkipped(schedule, data.requirements),
                  ]
                    .filter(Boolean)
                    .join(" · ")}
                  action={
                    <SettingsSwitch
                      checked={enabled}
                      // It can still be turned off.
                      disabled={
                        action.pending !== null || (!enabled && Boolean(data.plugin.refused))
                      }
                      label={`Run ${schedule.name}`}
                      onChange={(checked) =>
                        action.run(`schedule:${schedule.name}`, () =>
                          configurePluginSchedule(hostClient, {
                            pluginId: pluginId,
                            schedule: schedule.name,
                            enabled: checked,
                          }),
                        )
                      }
                    />
                  }
                />
              </div>
            );
          })}
        </div>
      ) : null}
      <SettingsError message={action.error} />
      {runs.error ? (
        <RunsReadFailure
          error={runs.error}
          retry={() => void runs.reload()}
          what="this plugin's scheduled runs"
        />
      ) : !runs.loaded ? (
        <LoadingRows label="Loading scheduled runs" rows={1} />
      ) : null}
      {runs.pending.map((run) => (
        <div className="plugin-approval" key={run.id}>
          <p className="plugin-approval__title">
            <Icon name="clock" />
            {run.schedule} is waiting for you
            {run.expiresAt ? (
              <span className="settings-footnote"> · until {formatWhen(run.expiresAt)}</span>
            ) : null}
          </p>
          {run.approval ? (
            <>
              <p className="settings-footnote">
                It wants to run <code>{run.approval.tool}</code> with exactly:
              </p>
              <pre className="plugin-arguments">
                {JSON.stringify(run.approval.arguments, null, 2)}
              </pre>
            </>
          ) : null}
          <p className="settings-footnote">Answer it in its task.</p>
        </div>
      ))}
      {runs.more ? (
        <button
          className="btn btn--small"
          disabled={runs.loadingMore}
          onClick={() => void runs.showMore()}
          type="button"
        >
          Show more approvals
        </button>
      ) : null}
      {runs.recent.length ? (
        <details className="plugin-runs">
          <summary>Recent runs</summary>
          <div className="card">
            {runs.recent.map((run) => (
              <SettingsRow
                key={run.id}
                title={run.schedule}
                detail={`${pluginScheduledRunLabel(run)}${run.scheduledAt ? ` · ${formatWhen(run.scheduledAt)}` : ""}`}
              />
            ))}
          </div>
        </details>
      ) : null}
    </section>
  );
}

/** A run read that failed, said as a failure: never as "nothing has run". */
function RunsReadFailure({
  error,
  retry,
  what,
}: {
  readonly error: import("@opensteer/client/feedback").ClientIssue;
  readonly retry: () => void;
  readonly what: string;
}) {
  return (
    <InlineFailure action={{ label: feedbackActions.tryAgain, run: retry }}>
      {readWords({ ...error, resource: what })}
    </InlineFailure>
  );
}

function WorkflowsSection({
  data,
  runs,
}: {
  readonly data: InstalledPluginView;
  readonly runs: WorkflowRuns;
}) {
  const { hostClient } = useShell();
  const action = usePluginAction();
  const [starting, setStarting] = useState<
    NonNullable<InstalledPluginView["workflows"]>[number] | null
  >(null);
  return (
    <section className="settings-group">
      <h2 className="settings-group__title">Workflows</h2>
      {data.workflows === null && !data.plugin.refused ? (
        <p className="settings-footnote">
          {pluginView(data.plugin).needs.every(({ blocks }) => !blocks)
            ? "This version's workflows couldn't be read, so none can be started. Runs already under way are below."
            : "Workflows can be started once its accounts are connected and a version builds. Runs already under way are below."}
        </p>
      ) : null}
      <div className="card">
        {data.workflows?.map((workflow) => (
          <SettingsRow
            key={workflow.name}
            title={workflow.name}
            detail={workflow.description ?? undefined}
            action={
              data.plugin.refused ? null : (
                <button
                  className="btn btn--small"
                  onClick={() => setStarting(workflow)}
                  type="button"
                >
                  Start
                </button>
              )
            }
          />
        ))}
        {runs.visible.map((run) => (
          <SettingsRow
            className="plugin-run"
            key={run.id}
            title={run.workflow}
            detail={`${pluginWorkflowRunLabel(run)} · ${formatWhen(run.createdAt)}`}
            action={
              pluginWorkflowRunLive(run) ? (
                <button
                  aria-label={`Stop ${run.workflow} run from ${formatWhen(run.createdAt)}`}
                  className="btn btn--small btn--ghost"
                  disabled={action.pending !== null}
                  onClick={() =>
                    action.run(`stop:${run.id}`, () =>
                      stopPluginWorkflow(hostClient, data.plugin.id, run.id).then(runs.retry),
                    )
                  }
                  type="button"
                >
                  {action.pending === `stop:${run.id}` ? "Stopping…" : "Stop"}
                </button>
              ) : undefined
            }
          />
        ))}
        {runs.loaded && runs.more ? (
          <button
            className="card__row plugins-link-row"
            disabled={runs.loadingMore}
            onClick={runs.showMore}
            type="button"
          >
            <span className="card__row-body">
              <span className="card__row-title">
                {runs.loadingMore ? "Loading…" : "Show more runs"}
              </span>
            </span>
          </button>
        ) : null}
      </div>
      {runs.error ? (
        <RunsReadFailure error={runs.error} retry={runs.retry} what="this plugin's workflow runs" />
      ) : !runs.loaded ? (
        <LoadingRows label="Loading workflow runs" rows={1} />
      ) : null}
      <SettingsError message={action.error} />
      {starting ? (
        <StartWorkflow
          onClose={() => setStarting(null)}
          onStarted={() => {
            setStarting(null);
            runs.retry();
          }}
          pluginId={data.plugin.id}
          workflow={starting}
        />
      ) : null}
    </section>
  );
}

function StartWorkflow({
  onClose,
  onStarted,
  pluginId,
  workflow,
}: {
  readonly onClose: () => void;
  readonly onStarted: () => void;
  readonly pluginId: string;
  readonly workflow: NonNullable<InstalledPluginView["workflows"]>[number];
}) {
  const { hostClient } = useShell();
  const form = pluginInputForm(workflow.inputSchema);
  const [answers, setAnswers] = useState<Record<string, string[]>>({});
  const action = usePluginAction();
  const titleId = useId();
  const content = pluginInputContent(form, answers);
  return (
    <Dialog
      labelledBy={titleId}
      onClose={onClose}
      title={<span id={titleId}>Start {workflow.name}</span>}
      footer={
        <>
          <button className="btn btn--ghost" onClick={onClose} type="button">
            Cancel
          </button>
          <button
            className="btn btn--primary"
            disabled={"problem" in content || action.pending !== null}
            onClick={() =>
              "content" in content &&
              action.run("start", () =>
                startPluginWorkflow(hostClient, pluginId, workflow.name, content.content).then(
                  onStarted,
                ),
              )
            }
            type="button"
          >
            {action.pending ? "Starting…" : "Start"}
          </button>
        </>
      }
    >
      <div className="plugins-form">
        {workflow.description ? <p>{workflow.description}</p> : null}
        <PluginFormFields answers={answers} form={form} onChange={setAnswers} />
        {"problem" in content && form.unsupported.length ? (
          <p className="settings-footnote">{content.problem}</p>
        ) : null}
        <SettingsError message={action.error} />
      </div>
    </Dialog>
  );
}

function WebhooksSection({
  data,
  reload,
}: {
  readonly data: InstalledPluginView;
  readonly reload: () => void;
}) {
  const { hostClient } = useShell();
  const action = usePluginAction();
  const [setup, setSetup] = useState<string | null>(null);
  return (
    <section className="settings-group">
      <h2 className="settings-group__title">Webhooks</h2>
      <div className="card">
        {data.webhooks.map((webhook) => (
          <SettingsRow
            key={webhook.id}
            title={webhook.name}
            detail={pluginWebhookStatusText(webhook)}
            action={
              // One that can't be set up now is only taken away.
              (webhook.status === "setup-required" && !data.plugin.refused) ||
              webhook.status === "stopping" ||
              webhook.status === "disabled" ? (
                <button
                  aria-label={`${webhook.status === "setup-required" ? "Finish setting up" : "Finish removing"} ${webhook.name}`}
                  className="btn btn--small btn--primary"
                  onClick={() => setSetup(webhook.id)}
                  type="button"
                >
                  {webhook.status === "setup-required" ? "Finish setup" : "Finish removal"}
                </button>
              ) : (
                <button
                  className="btn btn--small btn--ghost"
                  disabled={action.pending !== null}
                  type="button"
                  onClick={() =>
                    action.run(webhook.id, () =>
                      removePluginWebhook(hostClient, data.plugin.id, webhook.id).then(async () => {
                        const next = await readPluginWebhookSetup(
                          hostClient,
                          data.plugin.id,
                          webhook.id,
                        );
                        reload();
                        if (next.step === "remove") setSetup(webhook.id);
                      }),
                    )
                  }
                >
                  Remove
                </button>
              )
            }
          />
        ))}
      </div>
      <SettingsError message={action.error} />
      {data.webhookUnavailable ? (
        <p className="settings-footnote">{data.webhookUnavailable}</p>
      ) : null}
      {setup ? (
        <WebhookSetup
          onClose={() => {
            setSetup(null);
            reload();
          }}
          pluginId={data.plugin.id}
          webhookId={setup}
        />
      ) : null}
    </section>
  );
}

export function WebhookSetup({
  onClose,
  pluginId,
  webhookId,
}: {
  readonly onClose: () => void;
  readonly pluginId: string;
  readonly webhookId: string;
}) {
  const { hostClient } = useShell();
  const setup = useSettingsRead(
    () => readPluginWebhookSetup(hostClient, pluginId, webhookId),
    `webhook:${pluginId}:${webhookId}`,
    false,
    { pluginId, categories: ["webhooks", "webhookSources"] },
  );
  const titleId = useId();
  const action = usePluginAction();
  const [answers, setAnswers] = useState<Record<string, string[]>>({});
  const [secret, setSecret] = useState("");
  const [removing, setRemoving] = useState(false);
  const data = setup.data;
  const form = data ? pluginWebhookSetupForm(data) : null;
  const completion = data ? pluginWebhookSetupCompletion(pluginId, data, answers, secret) : null;
  const remove = () =>
    action.run("remove", () =>
      removePluginWebhook(hostClient, pluginId, webhookId).then(async () => {
        setRemoving(false);
        const next = await readPluginWebhookSetup(hostClient, pluginId, webhookId).catch(
          () => null,
        );
        if (next?.step === "remove") setup.reload();
        else onClose();
      }),
    );
  const footer =
    data?.step === "remove" ? (
      <button
        className="btn btn--danger"
        type="button"
        disabled={action.pending !== null}
        onClick={() =>
          action.run("confirm", () =>
            confirmPluginWebhookRemoval(hostClient, pluginId, webhookId).then(onClose),
          )
        }
      >
        I've removed it at the service
      </button>
    ) : data?.step === "configure" ? (
      removing ? (
        <>
          <button className="btn btn--ghost" onClick={() => setRemoving(false)} type="button">
            Keep it
          </button>
          <button
            className="btn btn--danger"
            disabled={action.pending !== null}
            onClick={remove}
            type="button"
          >
            {action.pending === "remove" ? "Removing…" : "Remove webhook"}
          </button>
        </>
      ) : (
        <>
          <button
            className="btn btn--ghost"
            disabled={action.pending !== null}
            onClick={() => setRemoving(true)}
            type="button"
          >
            Remove
          </button>
          <button
            className="btn btn--primary"
            disabled={!completion || "problem" in completion || action.pending !== null}
            onClick={() =>
              completion &&
              "command" in completion &&
              action.run("complete", () =>
                completePluginWebhookSetup(hostClient, completion.command).then(onClose),
              )
            }
            type="button"
          >
            {action.pending === "complete" ? "Finishing…" : "Done"}
          </button>
        </>
      )
    ) : data?.step === "done" ? (
      <button className="btn btn--primary" onClick={onClose} type="button">
        Close
      </button>
    ) : undefined;
  return (
    <Dialog
      labelledBy={titleId}
      onClose={onClose}
      footer={footer}
      title={
        <span id={titleId}>
          {data?.step === "remove"
            ? "Remove the webhook"
            : `Set up ${data?.webhook.name ?? "the webhook"}`}
        </span>
      }
    >
      <div className="plugins-form">
        <SettingsError message={action.error ?? setup.error} />
        {data && form ? (
          <>
            {data.unavailable ? (
              <Notice live tone="caution">
                {data.unavailable}
              </Notice>
            ) : null}
            {data.step === "done" ? (
              <p>This webhook is set up. {pluginWebhookStatusText(data.webhook)}.</p>
            ) : null}
            {data.instructions ? <p>{data.instructions}</p> : null}
            {data.step !== "done" ? (
              <CopyBlock label="Address to give the service" value={data.callbackUrl} />
            ) : null}
            {form.secret?.kind === "generated" ? (
              <CopyBlock label="Signing secret to give the service" value={form.secret.value} />
            ) : form.secret?.kind === "provider" ? (
              <label className="plugins-field">
                <span>Signing secret from the service</span>
                <input
                  autoComplete="off"
                  className="text-input"
                  onChange={(event) => setSecret(event.currentTarget.value)}
                  placeholder="Paste it here"
                  type="password"
                  value={secret}
                />
              </label>
            ) : null}
            {form.fields.fields.length || form.fields.unsupported.length ? (
              <PluginFormFields answers={answers} form={form.fields} onChange={setAnswers} />
            ) : null}
            {data.step === "configure" && form.secret?.kind === "generated" ? (
              <p className="settings-footnote">The secret is shown only until setup is done.</p>
            ) : null}
            {removing ? (
              <p className="settings-footnote">
                Removing it stops events from reaching this plugin. If the service already has this
                address, you'll be asked to remove it there too.
              </p>
            ) : null}
          </>
        ) : setup.error ? null : (
          <LoadingRows label="Loading setup" rows={2} />
        )}
      </div>
    </Dialog>
  );
}

function VersionsSection({
  data,
  reload,
}: {
  readonly data: InstalledPluginView;
  readonly reload: () => void;
}) {
  const { hostClient } = useShell();
  const action = usePluginAction();
  const [confirming, setConfirming] = useState<{
    readonly version: number;
    readonly label: string;
    readonly text: string;
  } | null>(null);
  const versions = usePluginSection(
    data.versions,
    data.versionCount,
    pluginVersionsReader(hostClient, data.plugin.id),
    `versions:${data.plugin.id}:${data.plugin.version}:${data.versionCount}`,
    hostClient,
  );
  const titleId = useId();
  // The button that chose a version goes from its row once it is chosen, and the keyboard with it.
  const heading = useRef<HTMLHeadingElement>(null);
  const chose = useRef(false);
  const standing = `${data.plugin.version}:${data.plugin.chosenVersion}`;
  useLayoutEffect(() => {
    if (!chose.current) return;
    chose.current = false;
    restoreFocus(null, () => heading.current);
  }, [standing]);
  // One version is no choice: the plugin says where it came from at the top.
  if (data.versionCount < 2) return null;
  const activate = (version: number, done: () => void) =>
    action.run("activate", () =>
      activatePluginVersion(hostClient, data.plugin.id, version).then(() => {
        done();
        reload();
      }),
    );
  return (
    <section className="settings-group">
      <h2 className="settings-group__title" ref={heading} tabIndex={-1}>
        Versions
      </h2>
      <div className="card">
        {versions.items.map(({ active, author, createdAt, version }) => {
          const { choice, note } = pluginVersionView(data.plugin, { active, version });
          return (
            <SettingsRow
              key={version}
              title={`Version ${version}`}
              detail={[pluginAuthorText(author), createdAt ? formatWhen(createdAt) : null, note]
                .filter(Boolean)
                .join(" · ")}
              action={
                <>
                  {active ? <span className="chip chip--ok">In use</span> : null}
                  {choice ? (
                    <button
                      className="btn btn--small"
                      disabled={action.pending !== null}
                      onClick={() =>
                        choice.confirm
                          ? setConfirming({ version, label: choice.label, text: choice.confirm })
                          : activate(version, () => restoreFocus(null, () => heading.current))
                      }
                      type="button"
                    >
                      {choice.label}
                    </button>
                  ) : null}
                </>
              }
            />
          );
        })}
        <SectionPages
          label={`Show all ${data.versionCount} versions`}
          noun="versions"
          section={versions}
        />
      </div>
      <p className="settings-footnote">Stored data stays available when you switch versions.</p>
      <SettingsError message={action.error} />
      {confirming ? (
        <Dialog
          labelledBy={titleId}
          narrow
          onClose={() => setConfirming(null)}
          title={<span id={titleId}>{confirming.label}?</span>}
          footer={
            <>
              <button className="btn btn--ghost" onClick={() => setConfirming(null)} type="button">
                Cancel
              </button>
              <button
                className="btn btn--primary"
                disabled={action.pending !== null}
                onClick={() => {
                  chose.current = true;
                  activate(confirming.version, () => setConfirming(null));
                }}
                type="button"
              >
                {action.pending ? "Switching…" : confirming.label}
              </button>
            </>
          }
        >
          <p>{confirming.text}</p>
        </Dialog>
      ) : null}
    </section>
  );
}

function RemoveSection({ data }: { readonly data: InstalledPluginView }) {
  const { hostClient } = useShell();
  const navigate = useNavigate();
  const action = usePluginAction();
  const [confirming, setConfirming] = useState(false);
  const removal = pluginRemoval(data);
  return (
    <section aria-label="Remove" className="device-remove">
      <button className="btn btn--danger" onClick={() => setConfirming(true)} type="button">
        {removal.label}
      </button>
      {confirming ? (
        <ConfirmDialog
          busy={action.pending ? "Removing…" : null}
          confirm={removal.confirm}
          lines={removal.lines}
          onClose={() => setConfirming(false)}
          onConfirm={() =>
            action.run("remove", () =>
              removePlugin(hostClient, data.plugin.id).then(() => navigate(pluginsPath)),
            )
          }
          title={removal.title}
        >
          <SettingsError message={action.error} />
        </ConfirmDialog>
      ) : null}
    </section>
  );
}
