import { taskStarters } from "@opensteer/client/host";
import type { ReactNode } from "react";

/**
 * Home: what should your agent do, and the composer that starts it. Tasks are
 * in the sidebar until Done.
 */
export function TasksHome({
  agentHome,
  computer = null,
  composer,
  firstRun,
  header,
  needsAccount = false,
  onConnectAccount,
  onSuggestion,
}: {
  /** Agent home's path on the Home computer; null until the Host says. */
  readonly agentHome: string | null;
  /** The selected execution computer, when chosen in the composer. */
  readonly computer?: { readonly home: boolean; readonly name: string } | null;
  readonly composer: ReactNode;
  /** No task yet: a line about where the agent works, and a few asks to start from. */
  readonly firstRun: boolean;
  readonly header?: ReactNode;
  /** No AI account is connected yet. */
  readonly needsAccount?: boolean;
  readonly onConnectAccount?: (() => void) | undefined;
  readonly onSuggestion: (text: string) => void;
}) {
  const locationLine =
    computer && !computer.home
      ? `Tasks start on ${computer.name}.`
      : agentHome === null
        ? "Tasks start on your main computer."
        : `Tasks start on your main computer, in ${agentHome}.`;
  return (
    <div
      className={firstRun ? "thread tasks-home tasks-home--first" : "thread tasks-home"}
      data-slot="home"
    >
      {header}
      <div className="tasks-home__scroll">
        <div className="tasks-home__inner">
          <div className="tasks-home__hero">
            <h1 className="hero__title">What do you want to get done?</h1>
            {firstRun ? (
              <p className="hero__subtitle">
                {locationLine}
                {needsAccount ? (
                  <>
                    {" "}
                    <button className="tasks-home__link" onClick={onConnectAccount} type="button">
                      Connect an AI account
                    </button>{" "}
                    to start.
                  </>
                ) : null}
              </p>
            ) : null}
          </div>
          {composer}
          {firstRun ? (
            <div className="hero__suggestions">
              {taskStarters.map((starter) => (
                <button
                  className={
                    starter.featured
                      ? "hero__suggestion hero__suggestion--featured"
                      : "hero__suggestion"
                  }
                  key={starter.title}
                  onClick={() => onSuggestion(starter.text)}
                  title={starter.text}
                  type="button"
                >
                  <span className="hero__suggestion-title">{starter.title}</span>
                  <span className="hero__suggestion-detail">{starter.detail}</span>
                </button>
              ))}
            </div>
          ) : null}
        </div>
      </div>
    </div>
  );
}
