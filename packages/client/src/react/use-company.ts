import type { CompanyAnswer, CompanyState } from "@opensteer/protocol";
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { createClientAction } from "../actions/client-action.js";
import {
  checkCompany,
  CompanyJoin,
  leaveCompany,
  readCompany,
  type CompanyBrowser,
} from "../company/company-join.js";
import { companyGateClosed, companyGateView, companyLine } from "../company/company-view.js";
import { companyJoinFacts, companyServerHost, companyWords } from "../company/company-words.js";
import type { ClientConnection } from "../connections/connection-controller.js";
import { presentClientIssue } from "../feedback/client-issue.js";
import type { HostClient } from "../host/client.js";
import { createClientRead } from "../reads/client-read.js";
import { useClientRead } from "./use-client-read.js";
import { useCompany } from "./use-host-snapshot.js";

/*
 * What the company's screens draw, the same in every app: the Home decides and says why, an app
 * only lays it out and opens its own kind of browser.
 */

/** The Company page's one read, with its times as of now; `refresh` asks the Home again. */
export function useCompanyRead(client: HostClient) {
  const company = useCompany(client);
  const [again, setAgain] = useState(false);
  const read = useMemo(
    () =>
      createClientRead(client, {
        key: "company",
        label: "your company",
        read: (signal) => readCompany(client, signal),
      }),
    [client],
  );
  // The Home says when something about it changed; the page then reads the whole of it again.
  const seen = useRef(company);
  useEffect(() => {
    if (seen.current === company) return;
    seen.current = company;
    void read.refresh();
  }, [company, read]);
  const state = useClientRead(read);
  return {
    ...state,
    company: state.data ? state.data.company : company,
    /** The person joins the company they are in once more, instead of reading about it. */
    joining: again,
    joinAgain: () => setAgain(true),
    joined: () => {
      setAgain(false);
      void read.refresh();
    },
    /** Null at the computer itself; undefined until the Home answered, or can't: then joining says why. */
    finishOn: state.data ? state.data.finishOn : state.status === "failed" ? null : undefined,
  };
}

/** Check now and Leave, one at a time, and why the last one came to nothing. */
export function useCompanyCommands(client: HostClient, onDone?: () => void) {
  const [pending, setPending] = useState<"check" | "leave" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const run = (kind: "check" | "leave", label: string, done: string) => {
    if (pending !== null) return;
    setPending(kind);
    setError(null);
    const action = createClientAction<void, unknown>(client, {
      key: kind,
      label,
      done,
      execute: () => (kind === "check" ? checkCompany(client) : leaveCompany(client)),
    });
    void action.run().then((outcome) => {
      action.dispose();
      setPending(null);
      if (outcome.kind === "confirmed") onDone?.();
      else if (outcome.issue) setError(presentClientIssue(outcome.issue).title);
    });
  };
  return {
    pending,
    error,
    check: () => run("check", "ask your company now", "asked"),
    /** Also puts away the notice that it ended. */
    leave: ({ done, label }: { readonly done: string; readonly label: string }) =>
      run("leave", label, done),
    dismiss: () => setError(null),
  };
}

/** Beside a message box while the company holds new work, or asks to be joined again. */
export function useCompanyHeld(client: HostClient) {
  const line = companyLine(useCompany(client));
  const { check, error, pending } = useCompanyCommands(client);
  return line && { ...line, detail: error ?? line.detail, checking: pending === "check", check };
}

/** A company the person joined by choice ended access: said until they put it away. */
export function useCompanyEnded(client: HostClient) {
  const company = useCompany(client);
  const { error, leave } = useCompanyCommands(client);
  return company?.status === "ended" && company.canLeave
    ? {
        name: company.name,
        detail: error ?? company.problem ?? "",
        putAway: () => leave({ label: "put this notice away", done: "put away" }),
      }
    : null;
}

export type CompanyJoinView = ReturnType<typeof useCompanyJoin>;
/** One person joining, for as long as this screen is up. `open` runs during their press. */
function useCompanyJoin(client: Pick<HostClient, "rpc">, open: () => CompanyBrowser) {
  const opener = useRef(open);
  opener.current = open;
  const [join] = useState(() => new CompanyJoin(client, () => opener.current()));
  useEffect(() => {
    void join.resume();
    return () => join.dispose();
  }, [join]);
  const step = useSyncExternalStore(join.subscribe, join.getSnapshot, join.getSnapshot);
  return {
    step,
    /** The company's page is open in the browser: what to say meanwhile, and its way back. */
    waiting:
      step.kind === "browser" ? { ...step, again: () => void join.start(step.server) } : null,
    starting: step.kind === "starting",
    joined: step.kind === "joined",
    error: step.kind === "asking" ? step.error : null,
    start: (server: string) => void join.start(server),
    cancel: join.cancel,
  };
}

/**
 * Joining as a page of Settings: the server's address, from a link or of the company joined
 * before, and the one button. Nothing is sent before the person presses it.
 */
export function useCompanyJoining(
  client: Pick<HostClient, "rpc">,
  input: {
    /** The company joined before, whose server doesn't know this computer any more. */
    readonly company: CompanyState | null;
    readonly finishOn: string | null | undefined;
    readonly server: string;
    readonly open: () => CompanyBrowser;
    readonly onJoined: () => void;
  },
) {
  const { company, finishOn, server } = input;
  const latest = useRef(input);
  latest.current = input;
  const join = useCompanyJoin(client, input.open);
  const { joined, starting } = join;
  useEffect(() => {
    if (joined) latest.current.onJoined();
  }, [joined]);
  const opening = starting || joined;
  return {
    ...join,
    title: company ? `Join ${company.name} again` : "Join a company",
    facts: companyJoinFacts(company?.name ?? null),
    opening,
    /** Not before the Home said that it can be done here. */
    ready: !opening && finishOn === null,
    label: opening ? companyWords.opening : `Continue to ${companyServerHost(server)}`,
    submit: () => join.start(server),
  };
}

const gatePollMs = 5_000;

/**
 * The company's whole screen, asked of the Home for as long as it is up: the Home closed every live
 * connection, so nothing else brings news. Whenever its answer changes the app connects again, and
 * the Home says whether it still waits.
 */
export function useCompanyGate(
  client: Pick<HostClient, "rpc"> & { readonly connection: ClientConnection },
  open: () => CompanyBrowser,
) {
  const join = useCompanyJoin(client, open);
  const [{ company, finishOn }, setShown] = useState<Omit<CompanyAnswer, "joining">>({
    company: null,
    finishOn: null,
  });
  const heard = useRef<string | null>(null);
  const { kind } = join.step;
  useEffect(() => {
    let live = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const ask = async () => {
      const answer = await readCompany(client).catch(() => null);
      if (!live) return;
      timer = setTimeout(() => void ask(), gatePollMs);
      const said = answer && JSON.stringify([answer.company, answer.finishOn]);
      if (!answer || said === heard.current) return;
      // The first answer too, where the gate opened since the Home closed this app's connection.
      if (heard.current !== null || !companyGateClosed(answer.company)) client.connection.retry();
      heard.current = said;
      // What it said last stays on screen while the app connects again.
      setShown((was) => ({ company: answer.company ?? was.company, finishOn: answer.finishOn }));
    };
    void ask();
    return () => {
      live = false;
      clearTimeout(timer);
    };
    // Also at every step of a join: joined, the gate opens.
  }, [client, kind]);
  const view = companyGateView(company, finishOn);
  // Nothing of a join, under way or refused, helps now; it is there again once the rules are.
  if (company?.status === "untrusted" && !join.joined)
    return { ...join, error: null, waiting: null, view };
  const step = join.joined
    ? { key: "joined", title: companyWords.joined, detail: null }
    : join.waiting && {
        key: "browser",
        title: companyWords.browserTitle,
        detail: join.waiting.detail,
      };
  return { ...join, view: step ? { ...view, ...step, facts: null, join: null } : view };
}
