import { useEffect, useRef, useState, type FormEvent } from "react";
import {
  accountFieldProblem,
  addAccountAddressField,
  addAccountChoice,
  addAccountComplete,
  addAccountInitialValues,
  groupSourcesByCategory,
  normalizeAccountUrl,
  serverAddressProblem,
  type AddAccountChoice,
} from "@opensteer/client/host";
import type { HarnessSourceDescriptor, HarnessSourceField } from "@opensteer/protocol";
import { acpAgentId, acpAgents, type HarnessAccentColor } from "@opensteer/core";
import { Dialog } from "../../dialog.js";
import { Icon } from "../../icon.js";
import { AccentColorPicker } from "./accent-color-picker.js";

/** More ways in than this are quicker to search than to read. */
const searchFrom = 8;

const matches = (query: string, ...words: readonly (string | undefined)[]) => {
  const said = words.join(" ").toLocaleLowerCase();
  return query
    .toLocaleLowerCase()
    .split(/\s+/u)
    .every((word) => said.includes(word));
};

/**
 * "Add account" when an engine offers more than one source, or a source that
 * needs something typed before it can be signed in to: who the account talks
 * to, then only what that source asks for. The list and the fields are drawn
 * from the engine's own declaration, so a new source needs no change here.
 */
export function AddAccountDialog({
  continued = false,
  engineName,
  onClose,
  onSubmit,
  sources,
  whereLabel,
}: {
  readonly continued?: boolean;
  readonly engineName: string;
  readonly onClose: () => void;
  readonly onSubmit: (choice: AddAccountChoice, accentColor: HarnessAccentColor | null) => void;
  readonly sources: readonly HarnessSourceDescriptor[];
  /** The work location the account is added to, which is where it connects from. */
  readonly whereLabel: string;
}) {
  const only = sources.length === 1 ? sources[0] : undefined;
  const [source, setSource] = useState<HarnessSourceDescriptor | undefined>(only);
  const [values, setValues] = useState<Readonly<Record<string, string>>>(() =>
    addAccountInitialValues(only),
  );
  const [accentColor, setAccentColor] = useState<HarnessAccentColor | null>(null);
  const [query, setQuery] = useState("");
  // An address is only judged once the person has left it, so typing one out
  // doesn't flash an error at every keystroke on the way.
  const [touched, setTouched] = useState<ReadonlySet<string>>(new Set());
  const list = useRef<HTMLDivElement>(null);
  const form = useRef<HTMLFormElement>(null);
  // Going back lands on the source that was open, not at the top of the list.
  const left = useRef<string | null>(null);
  useEffect(() => {
    if (source === undefined && left.current !== null)
      list.current?.querySelector<HTMLElement>(`[value="${left.current}"]`)?.focus();
    else if (source !== undefined)
      form.current?.querySelector<HTMLElement>("input, select")?.focus();
  }, [source]);

  const choose = (next: HarnessSourceDescriptor) => {
    // Nothing to type: the sign-in itself is the next step.
    if (next.fields.length === 0) {
      onSubmit(addAccountChoice(next, {}), null);
      return;
    }
    setValues(addAccountInitialValues(next));
    setTouched(new Set());
    setSource(next);
  };

  if (source === undefined) {
    const groups = groupSourcesByCategory(
      sources.filter((candidate) => matches(query.trim(), candidate.label, candidate.detail)),
    );
    return (
      <Dialog
        continued={continued}
        footer={
          <button className="btn btn--ghost" onClick={onClose} type="button">
            Cancel
          </button>
        }
        labelledBy="add-account-title"
        onClose={onClose}
        title={`Add ${engineName} account`}
      >
        <div className="add-account" ref={list}>
          {sources.length > searchFrom ? (
            <SearchField label="Search providers" onChange={setQuery} value={query} />
          ) : null}
          {groups.map((group) => (
            <section aria-labelledby={`add-account-${group.kind}`} key={group.kind}>
              {groups.length > 1 || query ? (
                <h3 className="add-account__category" id={`add-account-${group.kind}`}>
                  {group.label}
                </h3>
              ) : (
                <h3 className="visually-hidden" id={`add-account-${group.kind}`}>
                  {group.label}
                </h3>
              )}
              <div className="settings-choice-group">
                {group.sources.map((candidate) => (
                  <button
                    className="settings-choice settings-choice--button"
                    key={candidate.sourceId}
                    onClick={() => choose(candidate)}
                    type="button"
                    value={candidate.sourceId}
                  >
                    <span className="settings-choice__copy">
                      <span className="settings-choice__title">{candidate.label}</span>
                      {candidate.detail ? (
                        <span className="settings-choice__detail">{candidate.detail}</span>
                      ) : null}
                    </span>
                    <Icon name="chevron-right" />
                  </button>
                ))}
              </div>
            </section>
          ))}
          {groups.length === 0 ? (
            <p className="add-account__none" role="status">
              No provider matches “{query.trim()}”.
            </p>
          ) : null}
        </div>
      </Dialog>
    );
  }

  const trimmed = (field: HarnessSourceField) => (values[field.id] ?? "").trim();
  const complete = addAccountComplete(source, values);
  const address = addAccountAddressField(source);
  const registry = source.sourceId === "acp-registry";
  const server = source.kind === "compatible-endpoint";
  const set = (id: string, value: string) => setValues((current) => ({ ...current, [id]: value }));

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (complete) onSubmit(addAccountChoice(source, values), accentColor);
  };
  return (
    <Dialog
      continued={continued}
      footer={
        <>
          {only ? null : (
            <button
              className="btn btn--ghost add-account__back"
              onClick={() => {
                left.current = source.sourceId;
                setSource(undefined);
              }}
              type="button"
            >
              Back
            </button>
          )}
          <button className="btn btn--ghost" onClick={onClose} type="button">
            Cancel
          </button>
          <button
            className="btn btn--primary"
            disabled={!complete}
            form="add-account-form"
            type="submit"
          >
            {registry ? "Install agent" : server ? "Connect" : "Continue"}
          </button>
        </>
      }
      labelledBy="add-account-title"
      onClose={onClose}
      title={only ? `Add ${engineName} account` : source.label}
    >
      <form className="add-account" id="add-account-form" onSubmit={submit} ref={form}>
        {source.detail ? <p className="field__hint">{source.detail}</p> : null}
        {source.fields.map((field) => {
          const shown = touched.has(field.id) && trimmed(field) !== "";
          const problem = shown ? accountFieldProblem(source, field, trimmed(field)) : null;
          const touch = () => {
            if (trimmed(field) !== "") setTouched((current) => new Set(current).add(field.id));
          };
          if (registry && field.id === "agent")
            return (
              <AgentPicker
                key={field.id}
                onBlur={touch}
                onChange={(agent) => set(field.id, agent)}
                problem={problem}
                value={values[field.id] ?? ""}
              />
            );
          const hint =
            problem ??
            (server && field === address
              ? `Opensteer connects from ${whereLabel}, so localhost is that computer.`
              : field.detail);
          return (
            <label className="field" key={field.id}>
              <span className="field__label">
                {field.label}
                {field.required === false ? " (optional)" : null}
              </span>
              {field.kind === "select" ? (
                <select
                  className="select-input"
                  id={`add-account-${field.id}`}
                  onChange={(event) => set(field.id, event.target.value)}
                  required={field.required !== false}
                  value={values[field.id] ?? ""}
                >
                  {field.defaultValue === undefined ? (
                    <option disabled={field.required !== false} value="">
                      {field.required === false ? "None" : "Choose…"}
                    </option>
                  ) : null}
                  {field.options?.map((option) => (
                    <option key={option.value} value={option.value}>
                      {option.label}
                    </option>
                  ))}
                </select>
              ) : (
                <input
                  aria-invalid={problem !== null}
                  autoCapitalize="off"
                  autoCorrect="off"
                  className="text-input"
                  id={`add-account-${field.id}`}
                  inputMode={field.kind === "url" ? "url" : "text"}
                  onBlur={() => {
                    touch();
                    if (
                      field.kind === "url" &&
                      trimmed(field) !== "" &&
                      serverAddressProblem(trimmed(field)) === null
                    )
                      set(field.id, normalizeAccountUrl(source, trimmed(field)));
                  }}
                  onChange={(event) => set(field.id, event.target.value)}
                  placeholder={field.placeholder}
                  required={field.required !== false}
                  spellCheck={false}
                  // Not type="url": the browser would refuse "localhost:11434",
                  // which is how servers print their own address.
                  type="text"
                  value={values[field.id] ?? ""}
                />
              )}
              {hint ? <span className="field__hint">{hint}</span> : null}
            </label>
          );
        })}
        <div className="field">
          <span className="field__label">Color (optional)</span>
          <AccentColorPicker onChange={setAccentColor} value={accentColor} />
        </div>
      </form>
    </Dialog>
  );
}

function SearchField({
  label,
  onChange,
  value,
}: {
  readonly label: string;
  readonly onChange: (value: string) => void;
  readonly value: string;
}) {
  return (
    <label className="ai-search">
      <Icon name="search" />
      <input
        aria-label={label}
        autoComplete="off"
        autoFocus
        className="text-input"
        onChange={(event) => onChange(event.target.value)}
        placeholder={label}
        spellCheck={false}
        type="search"
        value={value}
      />
    </label>
  );
}

/**
 * An agent from the ACP Registry, found by its name or its ID. The list here
 * is the one Opensteer ships with, so an agent published since is used by ID.
 */
function AgentPicker({
  onBlur,
  onChange,
  problem,
  value,
}: {
  readonly onBlur: () => void;
  readonly onChange: (agent: string) => void;
  readonly problem: string | null;
  readonly value: string;
}) {
  const [typed, setTyped] = useState(value);
  const query = typed.trim();
  const listedAgent = (text: string) => acpAgents.find(({ id }) => id === text);
  const found = (text: string) => acpAgents.filter(({ id, name }) => matches(text, name, id));
  const shown = found(query);
  const unlisted =
    query !== "" && !listedAgent(query) && acpAgentId.safeParse(query).success ? query : null;
  return (
    <div className="field">
      <label className="field__label" htmlFor="add-account-agent">
        Agent
      </label>
      <input
        aria-controls="add-account-agents"
        aria-invalid={problem !== null}
        autoCapitalize="off"
        autoComplete="off"
        autoCorrect="off"
        className="text-input"
        id="add-account-agent"
        onBlur={onBlur}
        onChange={(event) => {
          const next = event.target.value;
          setTyped(next);
          // Half a name is a search, not an agent; only what nothing here matches is taken as an ID.
          const text = next.trim();
          onChange(listedAgent(text) || found(text).length === 0 ? text : "");
        }}
        placeholder="Search by name or ID"
        spellCheck={false}
        type="text"
        value={typed}
      />
      {problem ? <span className="field__hint">{problem}</span> : null}
      <div
        aria-label="Agents"
        className="add-account__agents"
        hidden={shown.length === 0 && unlisted === null}
        id="add-account-agents"
        role="group"
      >
        {shown.map(({ id, name }) => (
          <button
            aria-pressed={id === value}
            className="add-account__agent"
            key={id}
            onClick={() => onChange(id)}
            type="button"
          >
            <span>{name}</span>
            <code>{id}</code>
            {id === value ? <Icon name="check" /> : null}
          </button>
        ))}
        {unlisted ? (
          <button
            aria-pressed={unlisted === value}
            className="add-account__agent"
            onClick={() => onChange(unlisted)}
            type="button"
          >
            <span>Use “{unlisted}”</span>
            {unlisted === value ? <Icon name="check" /> : null}
          </button>
        ) : null}
      </div>
    </div>
  );
}
