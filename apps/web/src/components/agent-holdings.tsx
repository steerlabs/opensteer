import {
  holdingControl,
  isolatedPlainSentence,
  type AgentHolding,
  type HostClient,
} from "@opensteer/client/host";
import type { ReactNode } from "react";
import { OutsideName } from "../ui/address-text.js";
import { ActionLine } from "./action-line.js";
import { Icon } from "./icon.js";
import { useAction, type ActionLineValue } from "./use-action.js";
import { taskPath } from "./workspace/navigation.js";
import { useTabCloseLine, useTabCloser } from "./workspace/tab-closer.js";
import { useWorkspace } from "./workspace/workspace-context.js";

/**
 * What an agent is at now, by name: each tab it holds, with Close, and each task it started that
 * works, with Stop. Either ends that one thing and leaves the agent at work; its own Stop is below.
 */
export function AgentHoldings({
  client,
  holdings,
}: {
  readonly client: HostClient;
  readonly holdings: readonly AgentHolding[];
}) {
  if (holdings.length === 0) return null;
  return (
    <div className="agent-holdings">
      <ul aria-label="What it is at now" className="agent-holdings__list">
        {holdings.map((holding) => (
          <li key={holding.id}>
            {holding.kind === "tab" ? (
              <HeldTab holding={holding} />
            ) : (
              <StartedTask client={client} holding={holding} />
            )}
          </li>
        ))}
      </ul>
    </div>
  );
}

function HeldTab({ holding }: { readonly holding: Extract<AgentHolding, { kind: "tab" }> }) {
  const { nav } = useWorkspace();
  const close = useTabCloser();
  return (
    <Holding
      control={holdingControl(holding)}
      icon={<Icon name="globe" />}
      line={useTabCloseLine(holding.id)}
      name={holding.name}
      onControl={() => close({ key: holding.id })}
      onOpen={() => nav.showPlace({ kind: "tab", tabId: holding.id }, { byPerson: true })}
    />
  );
}

function StartedTask({
  client,
  holding,
}: {
  readonly client: HostClient;
  readonly holding: Extract<AgentHolding, { kind: "task" }>;
}) {
  const { nav } = useWorkspace();
  const stop = useAction(client, {
    label: "stop this task",
    done: "stopped",
    happened: "this task stopped",
    execute: () => client.stopTask(holding.id),
  });
  return (
    <Holding
      busy={stop.running}
      control={holdingControl(holding)}
      icon={<Icon name="list" />}
      line={stop.line}
      name={holding.name}
      onControl={() => void stop.run()}
      onOpen={() => nav.openConversation(taskPath(holding.id))}
    />
  );
}

function Holding({
  busy = false,
  control,
  icon,
  line,
  name,
  onControl,
  onOpen,
}: {
  readonly busy?: boolean;
  readonly control: "Close" | "Stop";
  readonly icon: ReactNode;
  readonly line: ActionLineValue | null;
  readonly name: string;
  readonly onControl: () => void;
  readonly onOpen: () => void;
}) {
  return (
    <>
      <div className="agent-holdings__row">
        <button className="agent-holdings__open" onClick={onOpen} type="button">
          {icon}
          <span className="agent-holdings__name">
            <OutsideName value={name} />
          </span>
        </button>
        <button
          aria-label={isolatedPlainSentence([`${control} `, { name }])}
          className="btn btn--small btn--ghost agent-holdings__control"
          disabled={busy}
          onClick={onControl}
          type="button"
        >
          {control}
        </button>
      </div>
      {line ? <ActionLine line={line} wrap /> : null}
    </>
  );
}
