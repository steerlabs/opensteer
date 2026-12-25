import {
  useCompanyCommands,
  useCompanyJoining,
  useCompanyRead,
  companyFinishOn,
  companyPageView,
  companyWords,
  type CompanyItem,
  type CompanyMark,
} from "@opensteer/client/company";
import { useMinuteClock } from "@opensteer/client/react";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { Link, Navigate, useSearchParams } from "react-router";
import { companyLinkServer, type CompanyState } from "@opensteer/protocol";
import { useShell } from "../app-shell.js";
import { ConfirmDialog } from "../dialog.js";
import { Icon } from "../icon.js";
import { pluginPath, pluginsPath } from "../plugins/plugin-paths.js";
import {
  SectionHeader,
  SettingsError,
  SettingsGroup,
  SettingsRow,
  SettingsUnreadable,
} from "../settings/primitives.js";
import { CompanyBrowserWait, CompanyFacts, openCompanyBrowser } from "./company-join.js";

/**
 * Settings › Company: everything about the one this Opensteer works for, or joining the one a link
 * names (`companyJoinPath`). Without either there is no such page, and nothing is asked.
 */
export default function CompanySection() {
  const { snapshot } = useShell();
  const linked = companyLinkServer(useSearchParams()[0]);
  if (snapshot.company || linked) return <Company linked={linked} />;
  return snapshot.loadedResources.includes("settings") ? <Navigate replace to="/settings" /> : null;
}

function Company({ linked }: { readonly linked: string | null }) {
  const { hostClient, snapshot } = useShell();
  const read = useCompanyRead(hostClient);
  const { company, refresh, status } = read;
  if (company && !read.joining)
    return (
      <CompanyPage
        company={company}
        onJoinAgain={read.joinAgain}
        refresh={refresh}
        unreadable={status === "ready" && read.issue !== null}
      />
    );
  const old = snapshot.companyAvailable === false;
  if (!company && (old || status === "failed"))
    return (
      <>
        <CompanyHeader title={companyWords.entry} />
        {old ? (
          <p className="settings-footnote">
            Update Opensteer on the computer your agents run on to join a company.
          </p>
        ) : (
          <SettingsUnreadable label="your company" onRetry={refresh} />
        )}
      </>
    );
  const server = company?.server ?? linked;
  return server ? (
    <JoinCompany company={company} finishOn={read.finishOn} onDone={read.joined} server={server} />
  ) : null;
}

/** Joining: the address, what the company will be able to do here, and only then the browser. */
function JoinCompany({
  company,
  finishOn,
  onDone,
  server,
}: {
  readonly company: CompanyState | null;
  readonly finishOn: string | null | undefined;
  readonly onDone: () => void;
  readonly server: string;
}) {
  const { desktopBridge, hostClient } = useShell();
  const join = useCompanyJoining(hostClient, {
    company,
    finishOn,
    server,
    open: () => openCompanyBrowser(desktopBridge),
    onJoined: onDone,
  });
  if (join.waiting)
    return (
      <div className="company-join">
        <CompanyHeader title={companyWords.browserTitle} lead={join.waiting.detail} />
        <CompanyBrowserWait join={join} />
      </div>
    );
  return (
    <>
      <CompanyHeader
        title={join.title}
        lead={company ? null : "For AI accounts, plugins and instructions from your company."}
      />
      <div className="company-join">
        <SettingsGroup heading={null} headingId="settings-company-server">
          <SettingsRow detail={server} title={companyWords.joinField} />
        </SettingsGroup>
        {finishOn ? (
          <p className="notice" role="status">
            {companyFinishOn(finishOn)}
          </p>
        ) : null}
        <CompanyFacts facts={join.facts} />
        <SettingsError message={join.error} />
        <div className="company-moves">
          {finishOn ? null : (
            <button
              aria-busy={join.opening}
              className="btn btn--primary"
              disabled={!join.ready}
              onClick={join.submit}
              type="button"
            >
              {join.label}
            </button>
          )}
          {company ? (
            <button className="btn btn--ghost" onClick={onDone} type="button">
              {companyWords.cancel}
            </button>
          ) : null}
        </div>
      </div>
    </>
  );
}

/**
 * A screen's title. When the screen takes the place of the one whose button was pressed, that
 * button is gone, and the keyboard and a screen reader go here.
 */
function CompanyHeader({ lead, title }: { readonly lead?: ReactNode; readonly title: string }) {
  const header = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const heading = header.current?.querySelector("h1");
    if (!heading || document.activeElement !== document.body) return;
    heading.tabIndex = -1;
    heading.focus();
  }, [title]);
  return (
    <div className="company-header" ref={header}>
      <SectionHeader lead={lead} title={title} />
    </div>
  );
}

const markTones = {
  ok: "",
  warn: " plugins-status--attention",
  bad: " plugins-status--error",
  off: " plugins-status--muted",
};
function Mark({ mark }: { readonly mark: CompanyMark }) {
  return (
    <span className={`plugins-status${markTones[mark.tone]}`}>
      <span aria-hidden className="plugins-status__dot" />
      {mark.label}
    </span>
  );
}

function CompanyPage({
  company,
  onJoinAgain,
  refresh,
  unreadable,
}: {
  readonly company: CompanyState;
  readonly onJoinAgain: () => void;
  readonly refresh: () => void;
  readonly unreadable: boolean;
}) {
  const { hostClient } = useShell();
  const view = companyPageView(company, new Date(useMinuteClock(true)));
  const [asking, setAsking] = useState(false);
  const { check, dismiss, error, leave, pending } = useCompanyCommands(hostClient, () => {
    setAsking(false);
    refresh();
  });
  const { headings, inForce, leave: out } = view;
  const checking = pending === "check";
  return (
    <>
      <CompanyHeader title={view.name} />
      <SettingsGroup heading={null} headingId="settings-company">
        <SettingsRow
          action={
            view.action === "join" ? (
              <button className="btn btn--primary" onClick={onJoinAgain} type="button">
                {companyWords.joinAgain}
              </button>
            ) : view.action ? (
              <button
                aria-busy={checking}
                aria-disabled={checking}
                className="btn"
                onClick={check}
                type="button"
              >
                {checking ? companyWords.checking : companyWords.checkNow}
              </button>
            ) : null
          }
          detail={view.detail}
          title={<Mark mark={view.mark} />}
        />
        {view.facts.map(({ label, value }) => (
          <SettingsRow detail={value} key={label} title={label} />
        ))}
      </SettingsGroup>
      <SettingsError message={asking ? null : error} />
      {unreadable ? <SettingsUnreadable held label="your company" onRetry={refresh} /> : null}

      {inForce ? (
        <>
          <SettingsGroup heading={headings.gives} headingId="settings-company-gives">
            {view.gives.map((item) => (
              <ItemRow item={item} key={item.key} />
            ))}
          </SettingsGroup>
          <SettingsGroup heading={headings.limits} headingId="settings-company-limits">
            {view.limits.map((limit) => (
              <SettingsRow key={limit} title={limit} />
            ))}
          </SettingsGroup>
          <SettingsGroup heading={headings.sees} headingId="settings-company-sees">
            {view.sees.map((seen) => (
              <SettingsRow key={seen} title={seen} />
            ))}
          </SettingsGroup>
        </>
      ) : null}

      {out ? (
        <SettingsGroup heading={null} headingId="settings-company-leave">
          <SettingsRow
            action={
              <button
                aria-disabled={pending === "leave"}
                className="btn"
                onClick={() => (out.confirm ? setAsking(true) : leave(out.words))}
                type="button"
              >
                {out.press}
              </button>
            }
            detail={out.detail}
            title={out.title}
          />
        </SettingsGroup>
      ) : view.keeps ? (
        <p className="settings-footnote">{view.keeps}</p>
      ) : null}
      {view.help ? (
        <p className="settings-footer-link">
          <a className="settings-link" href={view.help.url} rel="noreferrer" target="_blank">
            {view.help.label}
          </a>
        </p>
      ) : null}
      {asking && out?.confirm ? (
        <ConfirmDialog
          busy={pending === "leave" ? companyWords.leaving : null}
          confirm={out.confirm.press}
          lines={out.confirm.lines}
          onClose={() => {
            setAsking(false);
            dismiss();
          }}
          onConfirm={() => leave(out.words)}
          title={out.confirm.title}
        >
          <SettingsError message={error} />
        </ConfirmDialog>
      ) : null}
    </>
  );
}

/** One thing the company gives: opened where such things already are. */
function ItemRow({
  item: { detail, id, kind, mark, name, offered },
}: {
  readonly item: CompanyItem;
}) {
  const to = offered
    ? `${pluginsPath}/catalog`
    : id === null
      ? null
      : kind === "plugin"
        ? pluginPath(id)
        : `/settings/ai?account=${encodeURIComponent(id)}`;
  const body = (
    <>
      <span className="card__row-body">
        <span className="card__row-title">{name}</span>
        {detail ? <span className="card__row-detail">{detail}</span> : null}
      </span>
      {mark ? <Mark mark={mark} /> : null}
    </>
  );
  return to ? (
    <Link className="card__row devices-row" to={to}>
      {body}
      <Icon className="devices-row__chevron" name="chevron-right" />
    </Link>
  ) : (
    <div className="card__row devices-row">{body}</div>
  );
}
