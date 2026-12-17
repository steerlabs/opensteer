import { useEffect, useRef, useState } from "react";
import { Link, useLocation } from "react-router";
import { useHostSelector } from "@opensteer/client/react";
import {
  heldThread,
  interfaceChangeScope,
  interfaceDraft,
  interfaceReviewChoice,
  type PersonalCommandAction,
  reviewableBuild,
  selectInterface,
  startInterfaceUpdate,
  unwrapRpcResult,
} from "@opensteer/client/host";
import {
  defaultUiUpdateRequest,
  uiUpdateRequestMax,
  type UiBuild,
  type UiPlatform,
  type UiPlatformState,
} from "@opensteer/protocol";
import { desktopBridge } from "../../../desktop/desktop-bridge.js";
import { useShell } from "../../app-shell.js";
import { Icon } from "../../icon.js";
import { failureWords } from "../../use-action.js";
import { Dialog } from "../../dialog.js";
import { AreaLink, useAreaNavigate } from "../../workspace/area-link.js";
import { taskAt, taskPath } from "../../workspace/navigation.js";
import { SettingsDisclosure, SettingsError, SettingsRow } from "../primitives.js";
import { useSettingsRead } from "../use-settings-read.js";
import {
  inSafeMode,
  openCustomHere,
  standardDesktopWindow,
  useWindowRecovery,
  type WindowIssue,
} from "./interface-window.js";

const platforms = [
  ["web", "Desktop & web"],
  ["mobile", "Phone sidebar"],
] as const;

function buildTitle(build: UiBuild): string {
  return `Build ${build.buildId.slice(4, 12)}`;
}

/** The shared selection. The current window may be using Standard independently. */
function interfaceDetail(platform: UiPlatform, active: UiBuild | null): string {
  if (!active) return "Standard";
  if (!active.compatible)
    return platform === "mobile"
      ? "Standard is active. The selected sidebar is incompatible with this version of Opensteer. Ask an agent for a new preview."
      : "Standard is active. Your custom interface needs an update to work with this version of Opensteer.";
  const name = active.author.label || buildTitle(active);
  return active.behind
    ? `Custom · ${name}. You can update this interface for the current version of Opensteer.`
    : `Custom · ${name}`;
}

const reviewUpgradeHint =
  "Update Opensteer on the computer your agents run on to review custom interfaces before switching.";

const settingsPath = "/settings/general#settings-general-interface";

/** The Home's interface builds, read again whenever another client publishes or switches one. */
function useUiState(enabled = true) {
  const { hostClient } = useShell();
  return useSettingsRead(
    async () => (enabled ? unwrapRpcResult(await hostClient.rpc["ui.get"]({})) : null),
    enabled ? "ui-builds" : "ui-builds:off",
    true,
    undefined,
    "interface builds",
    enabled ? "settings" : undefined,
  );
}

/**
 * Refreshes a web browser tab immediately when the Home's served web interface
 * changes (e.g. `ui.publish`, `ui.activate`, or Disconnect revert). Skipped in
 * safe mode and in the Desktop app, where Desktop main owns switching origins.
 */
export function useWebInterfaceRefresh(onReload: () => void = () => window.location.reload()) {
  const { hostClient } = useShell();
  const safeMode = inSafeMode();
  const served = /^https?:$/u.test(window.location.protocol) && desktopBridge() === null;
  const read = useUiState(served && !safeMode);
  const active = read.data?.platforms.web.active;
  const servedBuildId = active?.compatible ? active.buildId : null;
  const baselineRef = useRef<{
    readonly hostClient: typeof hostClient;
    readonly buildId: string | null;
  } | null>(null);
  const reloadingRef = useRef(false);
  const reloadRef = useRef(onReload);
  reloadRef.current = onReload;

  useEffect(() => {
    if (!served || safeMode || !read.data || reloadingRef.current) return;
    const baseline = baselineRef.current;
    if (baseline === null || baseline.hostClient !== hostClient) {
      baselineRef.current = { hostClient, buildId: servedBuildId };
      return;
    }
    if (baseline.buildId !== servedBuildId) {
      reloadingRef.current = true;
      reloadRef.current();
    }
  }, [hostClient, read.data, safeMode, served, servedBuildId]);
}

export function WebInterfaceRefresh({
  onReload,
}: {
  readonly onReload?: () => void;
} = {}) {
  useWebInterfaceRefresh(onReload);
  return null;
}

/** The request is independent of the current page and its composer draft. */
function StartUpdate({ web, onStarted }: { web: UiPlatformState; onStarted: () => void }) {
  const { hostClient } = useShell();
  const navigate = useAreaNavigate();
  const [request, setRequest] = useState<string | null>(null);
  const [starting, setStarting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const active = web.active;
  // Thread completion doesn't change settings. Follow an already loaded task without polling.
  const running = useHostSelector(hostClient, (snapshot) => {
    if (!web.updateTaskId) return false;
    const thread = heldThread(snapshot, web.updateTaskId);
    return thread
      ? !thread.doneAt && (thread.status === "running" || thread.status === "waiting")
      : web.updateRunning;
  });
  if (!active) return null;
  async function start(buildId: string) {
    if (starting) return;
    setStarting(true);
    setError(null);
    try {
      const id = await startInterfaceUpdate(hostClient, buildId, request?.trim());
      setRequest(null);
      onStarted();
      navigate(taskPath(id));
    } catch (caught) {
      setError(
        failureWords(caught) ??
          "The update task could not start. Try again when your computer and AI account are available.",
      );
    } finally {
      setStarting(false);
    }
  }
  const action = (
    <button
      type="button"
      className="btn btn--small btn--primary"
      disabled={starting || request?.trim() === ""}
      onClick={() => void start(active.buildId)}
    >
      {starting ? "Starting…" : "Start update task"}
    </button>
  );
  return (
    <>
      {web.updateTaskId ? (
        <AreaLink className="btn btn--small" to={taskPath(web.updateTaskId)}>
          Update task
        </AreaLink>
      ) : null}
      {running ? null : (
        <>
          {request === null ? action : null}
          <button
            className="btn btn--small btn--ghost"
            type="button"
            disabled={starting}
            onClick={() => {
              setError(null);
              setRequest(defaultUiUpdateRequest);
            }}
          >
            <Icon name="pencil" />
            Edit request
          </button>
          {request !== null ? (
            <Dialog
              title="Update my custom interface"
              onClose={() => {
                if (!starting) setRequest(null);
              }}
              footer={
                <>
                  <button
                    className="btn"
                    type="button"
                    disabled={starting}
                    onClick={() => setRequest(null)}
                  >
                    Cancel
                  </button>
                  {action}
                </>
              }
            >
              <label className="field">
                <span className="field__label">Task request</span>
                <textarea
                  className="text-input interface-request"
                  rows={4}
                  maxLength={uiUpdateRequestMax}
                  disabled={starting}
                  value={request}
                  onChange={(event) => setRequest(event.target.value)}
                />
                <span className="field__hint">
                  Uses your default AI account and computer. The agent prepares a copy for review.
                </span>
              </label>
              {error ? <SettingsError message={error} /> : null}
            </Dialog>
          ) : null}
          {error && request === null ? <SettingsError message={error} /> : null}
        </>
      )}
    </>
  );
}

export type InterfaceSelection = {
  platform: UiPlatform;
  build: UiBuild | null;
  expected: string | null | undefined;
};
function selection(
  platform: UiPlatform,
  state: UiPlatformState,
  build: UiBuild | null,
): InterfaceSelection {
  return {
    platform,
    build,
    expected: state.supportsReview ? (state.active?.buildId ?? null) : undefined,
  };
}

/** Open the same review as Settings, pinned to the exact selection the person was asked about. */
export function InterfaceRequestAction({
  goal,
  disabled,
}: {
  readonly goal: Extract<PersonalCommandAction, { type: "ui.activate" }>;
  readonly disabled: boolean;
}) {
  const { hostClient, openInterfaceReview } = useShell();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  async function review() {
    setLoading(true);
    setError(null);
    try {
      const state = unwrapRpcResult(await hostClient.rpc["ui.get"]({}));
      const current = interfaceReviewChoice(state, goal);
      if (current) openInterfaceReview(current);
      else setError("This selection has changed. Check the current interface in Settings.");
    } catch {
      setError("Couldn’t load this interface. Try again.");
    } finally {
      setLoading(false);
    }
  }
  return (
    <>
      <button
        className="btn btn--primary"
        type="button"
        disabled={disabled || loading}
        onClick={() => void review()}
      >
        {loading ? "Loading…" : "Review interface"}
      </button>
      {error && <p role="status">{error}</p>}
    </>
  );
}

/** Review never loads candidate HTML, code, a desktop bridge or a live Home in an iframe. */
export function ReviewInterface({
  choice,
  onClose,
  onApplied,
}: {
  choice: InterfaceSelection;
  onClose: () => void;
  onApplied?: () => void;
}) {
  const { hostClient, desktopDeployment } = useShell();
  const { platform, build, expected } = choice;
  const [windowIssue, setWindowIssue] = useState<WindowIssue | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [image, setImage] = useState<string | null>(null);
  const previewId = build?.review?.hasPreview ? build.buildId : null;
  const phone = platform === "mobile";
  const leaveSafeMode = !phone && build && inSafeMode();
  useEffect(() => {
    if (!previewId) return;
    const controller = new AbortController();
    void hostClient.rpc["ui.get"]({ previewBuildId: previewId }, { signal: controller.signal })
      .then((response) => {
        const state = unwrapRpcResult(response);
        if (!state.preview || state.preview.buildId !== previewId)
          throw new Error("Preview unavailable.");
        if (!controller.signal.aborted) setImage("data:image/png;base64," + state.preview.png);
      })
      .catch(() => {
        if (!controller.signal.aborted)
          setError("Could not load this preview. Reopen it to try again.");
      });
    return () => controller.abort();
  }, [hostClient, previewId]);
  async function apply() {
    setSaving(true);
    setError(null);
    try {
      if (!windowIssue) {
        await selectInterface(hostClient, platform, expected, build?.buildId ?? null);
        onApplied?.();
      }
      if (!phone && build) {
        const issue = await openCustomHere(desktopDeployment?.id, build);
        if (issue) {
          setWindowIssue(issue);
          return;
        }
      }
      onClose();
    } catch (caught) {
      setError(
        failureWords(caught) ??
          "Could not switch the interface. Review the current selection and try again.",
      );
    } finally {
      setSaving(false);
    }
  }
  if (windowIssue) {
    return (
      <Dialog
        title="Couldn’t switch this window"
        onClose={() => {
          if (!saving) onClose();
        }}
        footer={
          <>
            <button className="btn" type="button" disabled={saving} onClick={onClose}>
              Close
            </button>
            {windowIssue.retry ? (
              <button
                className="btn btn--primary"
                type="button"
                disabled={saving}
                onClick={() => void apply()}
              >
                {saving ? "Opening…" : "Try again here"}
              </button>
            ) : null}
          </>
        }
      >
        <div className="interface-review" role="alert">
          <p>Opensteer saved your choice for desktop and web. {windowIssue.message}</p>
        </div>
      </Dialog>
    );
  }
  const label = !build
    ? "Use Standard"
    : leaveSafeMode
      ? "Apply and leave safe mode"
      : !build.draft
        ? "Restore interface"
        : expected
          ? "Apply update"
          : "Enable & use interface";
  return (
    <Dialog
      title={
        !build
          ? phone
            ? "Use Standard on all phones?"
            : "Use Standard on desktop and web?"
          : phone
            ? "Review phone sidebar"
            : "Interface preview"
      }
      wide={!!previewId}
      onClose={() => {
        if (!saving) onClose();
      }}
      footer={
        <>
          <button className="btn" type="button" disabled={saving} onClick={onClose}>
            Cancel
          </button>
          <button
            className="btn btn--primary"
            type="button"
            disabled={saving || (!!previewId && !loaded)}
            onClick={() => void apply()}
          >
            {saving ? "Switching…" : label}
          </button>
        </>
      }
    >
      <div className="interface-review">
        {previewId ? (
          <>
            {!loaded && !error ? <p role="status">Loading preview…</p> : null}
            {image ? (
              <figure>
                <img
                  src={image}
                  onLoad={() => setLoaded(true)}
                  onError={() =>
                    setError("The preview could not be displayed. Ask for a new build.")
                  }
                  alt="Sample screenshot of the proposed interface"
                />
                <figcaption>Sample screenshot supplied with this build</figcaption>
              </figure>
            ) : null}
          </>
        ) : null}
        {build?.review?.sidebar ? (
          <p>
            Sidebar provided by <strong>{build.review.sidebar.plugin}</strong> using{" "}
            {build.review.sidebar.tool}. The plugin controls its content.
            {build.fileCount > 1 ? " Includes custom screens." : null}
          </p>
        ) : null}
        {build ? (
          <p>
            {buildTitle(build)} · {new Date(build.createdAt).toLocaleString()}{" "}
            {build.author.label ? " · " + build.author.label : null}
          </p>
        ) : null}
        <p>{interfaceChangeScope[platform]}</p>
        {leaveSafeMode ? (
          <p>This browser will leave safe mode and open Custom.</p>
        ) : !phone && build && standardDesktopWindow() && desktopBridge()?.openHomeUi ? (
          <p>This window will switch from Standard to Custom.</p>
        ) : null}
        {build ? (
          <p>
            <strong>Custom interfaces · Beta</strong>{" "}
            {phone
              ? "Enable only layouts and plugins you trust."
              : "Only apply code you trust. It can read conversations, receive Point selections before you send, and use desktop controls with your permissions."}
          </p>
        ) : null}
        {error ? <SettingsError message={error} /> : null}
      </div>
    </Dialog>
  );
}

export function StandardInterfaceNotice() {
  const { pathname } = useLocation();
  const taskId = taskAt(pathname);
  const read = useUiState();
  const [dismissed, setDismissed] = useState<string | null>(() => {
    try {
      return sessionStorage.getItem("opensteer.interface.dismissed");
    } catch {
      return null;
    }
  });
  const [review, setReview] = useState<InterfaceSelection | null>(null);
  const data = read.data;
  const web = data?.platforms.web;
  const active = web?.active;
  const recovery = useWindowRecovery(active);

  const here = taskId && web?.updateTaskId === taskId;
  const drafts =
    taskId && data
      ? platforms.flatMap(([platform]) => {
          const state = data.platforms[platform],
            build = interfaceDraft(state, taskId);
          return build ? [selection(platform, state, build)] : [];
        })
      : [];
  // Once the fallback has a replacement, offer that preview instead of starting another task.
  if (!drafts.length && !recovery && web && active && !active.compatible && !here) {
    const ready = interfaceDraft(web);
    if (ready) drafts.push(selection("web", web, ready));
  }
  const fallback = active && !active.compatible;
  const key =
    drafts.map((x) => x.build?.buildId).join() ||
    (recovery
      ? "local:" + (active?.buildId ?? "safe")
      : fallback && !here
        ? "fallback:" + active.buildId
        : "");
  function dismiss() {
    setDismissed(key);
    try {
      sessionStorage.setItem("opensteer.interface.dismissed", key);
    } catch {
      /* Session storage is optional. */
    }
  }
  if (!review && (!key || dismissed === key)) return null;
  let title: string, detail: string;
  if (drafts.length) {
    title =
      drafts.length === 1 && drafts[0]?.platform === "mobile"
        ? "Your phone sidebar is ready to review"
        : "Your preview is ready";
    detail = "Review the changes before applying them.";
  } else if (recovery) {
    ({ title, detail } = recovery);
  } else if (!web?.supportsReview) {
    title = "You’re using Standard";
    detail = reviewUpgradeHint;
  } else {
    title = "Your custom interface needs an update";
    detail =
      "You’re using Standard. An agent can update a copy using your default AI account. You’ll review it before switching.";
  }
  return (
    <div className="notice shell-operation interface-notice" role="status">
      <Icon name={drafts.length ? "eye" : "alert-circle"} />
      <div className="shell-operation__body">
        <strong className="shell-operation__title">{title}</strong>
        <p className="shell-operation__detail">{detail}</p>
        <div className="shell-operation__actions">
          {drafts.length ? (
            drafts.map((choice) => (
              <button
                key={choice.platform}
                type="button"
                className="btn btn--small btn--primary"
                onClick={() => setReview(choice)}
              >
                {choice.platform === "web" ? "Preview interface" : "Review phone sidebar"}
              </button>
            ))
          ) : recovery ? (
            recovery.action
          ) : fallback && web?.supportsReview && !here ? (
            <StartUpdate key={active.buildId} web={web} onStarted={read.reload} />
          ) : null}
          {(!here || recovery) && !drafts.length ? (
            <Link className="btn btn--small btn--ghost" to={settingsPath}>
              Interface settings
            </Link>
          ) : null}
        </div>
      </div>
      <button aria-label="Dismiss" className="icon-btn" type="button" onClick={dismiss}>
        <Icon name="close" />
      </button>
      {review ? (
        <ReviewInterface
          key={review.build?.buildId}
          choice={review}
          onClose={() => setReview(null)}
          onApplied={read.reload}
        />
      ) : null}
    </div>
  );
}

export function InterfaceGroup() {
  const read = useUiState();
  const [review, setReview] = useState<InterfaceSelection | null>(null);
  const data = read.data;
  const recovery = useWindowRecovery(data?.platforms.web.active);
  const location = useLocation();
  const navigate = useAreaNavigate();
  const state = data?.platforms.web;
  const restore =
    state && !state.active && state.restoreBuildId
      ? state.builds.find(
          (b) => b.buildId === state.restoreBuildId && !b.draft && reviewableBuild(b, state),
        )
      : undefined;
  const readyFresh = read.status === "ready" ? !read.stale && !read.refreshing : Boolean(read.data);
  // A native Restore request opens the ordinary review once, for that exact version only.
  // A stale link, a new draft or a changed selection can never activate a build.
  useEffect(() => {
    if (!state || !standardDesktopWindow() || !readyFresh) return;
    const requested = new URLSearchParams(location.search).get("restoreInterface");
    if (!requested) return;
    if (restore && requested === restore.buildId) setReview(selection("web", state, restore));
    navigate(settingsPath, { replace: true });
  }, [location.search, state, restore, navigate, readyFresh]);
  if (!data)
    return read.error ? (
      <>
        {standardDesktopWindow() ? (
          <SettingsRow
            title="This window is using Standard"
            detail="Reconnect to check which interface is selected for desktop and web."
          />
        ) : null}
        <SettingsError message={read.error} />
      </>
    ) : null;
  const { web, mobile } = data.platforms;
  const pending = interfaceDraft(web) || interfaceDraft(mobile);
  const incompatible = platforms.some(([key]) => data.platforms[key].active?.compatible === false);
  const current = recovery
    ? "Standard here"
    : web.active?.compatible
      ? "Custom"
      : mobile.active?.compatible
        ? "Custom on phone"
        : "Standard";
  const status = pending
    ? current + " · Preview ready"
    : incompatible
      ? current + " · Needs attention"
      : current;
  return (
    <SettingsDisclosure
      id="settings-general-interface"
      title="Interface"
      icon="devices"
      status={status}
      attention={!!recovery || !!pending || incompatible || !!read.error}
    >
      {recovery ? <SettingsRow {...recovery} /> : null}
      {platforms.map(([platform, title]) => {
        const state = data.platforms[platform],
          active = state.active;
        const saved = platform === "web" ? restore : undefined;
        const others = state.builds.filter(
          (b) => b.buildId !== active?.buildId && b.buildId !== saved?.buildId,
        );
        const latest = interfaceDraft(state);
        const showUpdate =
          platform === "web" &&
          state.supportsReview &&
          active &&
          (active.behind || !active.compatible) &&
          !latest;
        const choose = (build: UiBuild | null) => setReview(selection(platform, state, build));
        const previous = active?.review?.replaces
          ? others.find((b) => b.buildId === active.review?.replaces && b.compatible && !b.draft)
          : null;
        return (
          <div key={platform}>
            <SettingsRow
              title={title}
              detail={
                <>
                  {interfaceDetail(platform, active)}
                  {showUpdate ? " Uses your default AI account to prepare a preview." : null}
                </>
              }
              action={
                <>
                  {showUpdate ? (
                    <StartUpdate key={active.buildId} web={web} onStarted={read.reload} />
                  ) : null}
                  {saved ? (
                    <button className="btn" type="button" onClick={() => choose(saved)}>
                      Restore Custom Interface…
                    </button>
                  ) : null}
                  {previous ? (
                    <button className="btn" type="button" onClick={() => choose(previous)}>
                      Undo update
                    </button>
                  ) : null}
                  {active ? (
                    <button className="btn" type="button" onClick={() => choose(null)}>
                      {platform === "web"
                        ? "Use Standard on desktop and web"
                        : "Use Standard on phones"}
                    </button>
                  ) : null}
                </>
              }
            />
            {latest ? (
              <SettingsRow
                title="Preview ready"
                detail={latest.author.label || buildTitle(latest)}
                action={
                  <button className="btn btn--primary" type="button" onClick={() => choose(latest)}>
                    Review
                  </button>
                }
              />
            ) : null}
            {others.some((b) => b !== latest) ? (
              <details className="interface-history">
                <summary>Saved versions</summary>
                {others
                  .filter((b) => b !== latest)
                  .map((build) => (
                    <SettingsRow
                      key={build.buildId}
                      title={buildTitle(build)}
                      detail={[
                        new Date(build.createdAt).toLocaleString(),
                        build.author.label,
                        !build.compatible
                          ? "Incompatible"
                          : !reviewableBuild(build, state)
                            ? "Selection changed"
                            : build.draft
                              ? "Draft"
                              : null,
                      ]
                        .filter(Boolean)
                        .join(" · ")}
                      action={
                        reviewableBuild(build, state) ? (
                          <button className="btn" type="button" onClick={() => choose(build)}>
                            Review
                          </button>
                        ) : undefined
                      }
                    />
                  ))}
              </details>
            ) : null}
          </div>
        );
      })}
      {!web.supportsReview ? (
        <p className="interface-hint">{reviewUpgradeHint}</p>
      ) : !web.active && !restore && !mobile.active && !pending ? (
        <p className="interface-hint">
          Custom interfaces · Beta. Ask an agent in a task to customize Opensteer. You choose
          whether to use its preview.
        </p>
      ) : null}
      {review ? (
        <ReviewInterface
          key={review.build?.buildId}
          choice={review}
          onClose={() => setReview(null)}
          onApplied={read.reload}
        />
      ) : null}
      {read.error ? <SettingsError message={read.error} /> : null}
    </SettingsDisclosure>
  );
}
