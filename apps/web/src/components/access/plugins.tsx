import { useRef, useState, type ReactNode } from "react";
import { pluginRulesView, type AccessPluginView } from "@opensteer/client/access";
import { computerGlyph } from "@opensteer/client/computers";
import { useShell } from "../app-shell.js";
import { computerIcon } from "../computers/device-art.js";
import { Icon } from "../icon.js";
import { SegmentedControl } from "../segmented-control.js";
import { RuleLink, RuleRow, ToolPicker, type Editor } from "./editor.js";

type Rules = ReturnType<typeof pluginRulesView>;
type Source = Rules["sources"][number];
type EveryComputer = NonNullable<Rules["everyComputer"]>;

/**
 * What agents can do with a plugin, on its own page and nowhere else. One it works through in a
 * single way is chosen at once; on several computers or accounts each opens in place.
 */
export function PluginRules({
  plugin,
  editor,
  initial,
}: {
  plugin: AccessPluginView;
  editor: Editor;
  /** The computer or account whose rules a link opened. */
  initial?: string | null | undefined;
}) {
  const { snapshot } = useShell();
  const rules = pluginRulesView(plugin);
  const [open, setOpen] = useState<string | null>(
    () =>
      (initial &&
        rules.sources.find((s) => s.deviceId === initial || s.accountId === initial)?.key) ||
      null,
  );
  const every = useRef<HTMLDivElement>(null);
  const [only, ...rest] = rules.sources;
  if (!only) return null;
  const icon = (deviceId: string | null) => {
    const machine = snapshot.machines.find(({ id }) => id === deviceId);
    return deviceId ? (machine ? computerIcon(computerGlyph(machine)) : "laptop") : "key";
  };
  const { everyComputer } = rules;
  // The link that leads there closes with its own row, so the keyboard goes with it.
  const openEvery = () => {
    setOpen(everyComputer?.key ?? null);
    every.current?.querySelector("button")?.focus();
  };
  const fold = (source: Source | EveryComputer, mark: ReactNode) => (
    <div className="rule-fold" key={source.key} ref={source === everyComputer ? every : null}>
      <RuleRow
        title={source.title}
        summary={source.summary}
        mark={mark}
        open={open === source.key}
        onClick={() => setOpen(open === source.key ? null : source.key)}
      />
      {open === source.key ? (
        <SourceRules source={source} editor={editor} openEvery={openEvery} />
      ) : null}
    </div>
  );
  return (
    <section className="settings-group">
      <h2 className="settings-group__title">{rules.title}</h2>
      <div className="card">
        {everyComputer ? fold(everyComputer, <Icon name="devices" />) : null}
        {everyComputer || rest.length ? (
          rules.sources.map((source) => fold(source, <Icon name={icon(source.deviceId)} />))
        ) : (
          <div className="plugin-page__rules">
            <SourceRules source={only} editor={editor} openEvery={openEvery} />
          </div>
        )}
        {rules.tools?.length ? <PluginTools tools={rules.tools} /> : null}
      </div>
      {rules.who ? (
        <p className="settings-footnote">
          {rules.who.note} <RuleLink to={rules.who.destination}>{rules.who.label}</RuleLink>
        </p>
      ) : null}
    </section>
  );
}

function SourceRules({
  source,
  editor,
  openEvery,
}: {
  source: Source | EveryComputer;
  editor: Editor;
  openEvery: () => void;
}) {
  const { busy, save } = editor;
  return (
    <div className="rule-fold-body">
      {source.choices.length ? (
        <SegmentedControl
          ariaLabel={source.title}
          disabled={busy}
          value={source.decision}
          options={source.choices}
          onChange={(value) => {
            if (value !== source.decision) void save(source.change(value));
          }}
        />
      ) : null}
      {source.note ? (
        <p className="settings-footnote">
          {source.note}{" "}
          {source.link ? (
            <RuleLink to={source.link.destination}>{source.link.label}</RuleLink>
          ) : null}
        </p>
      ) : null}
      {source.picker ? (
        <ToolPicker
          busy={busy}
          picker={source.picker}
          onChange={(tools) => void save(source.changeTools(tools))}
        />
      ) : null}
      {source.limited ? (
        <p className="settings-footnote">
          {source.limited.note}{" "}
          <button className="settings-link" onClick={openEvery} type="button">
            {source.limited.label}
          </button>
        </p>
      ) : null}
    </div>
  );
}

/** Every tool it has, one press away: most people never need the list. */
function PluginTools({ tools }: { tools: NonNullable<Rules["tools"]> }) {
  return (
    <details className="plugin-tools">
      <summary className="card__row">
        <span className="card__row-title">
          {tools.length === 1 ? "See its tool" : `See all ${tools.length} tools`}
        </span>
        <Icon name="chevron-right" />
      </summary>
      <ul>
        {tools.map((tool) => (
          <li key={tool.name}>
            <span>{tool.title}</span>
            <small>{tool.detail}</small>
          </li>
        ))}
      </ul>
    </details>
  );
}
