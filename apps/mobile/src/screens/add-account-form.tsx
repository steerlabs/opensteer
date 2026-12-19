import {
  accountFieldProblem,
  addAccountAddressField,
  addAccountComplete,
  addAccountInitialValues,
  groupSourcesByCategory,
  normalizeAccountUrl,
  serverAddressProblem,
} from "@opensteer/client/host";
import { acpAgents, type HarnessAccentColor } from "@opensteer/core";
import type { HarnessSourceDescriptor, HarnessSourceField } from "@opensteer/protocol";
import { useState, type ReactNode } from "react";
import { Pressable, StyleSheet, View } from "react-native";
import { color, radius, space, touchTarget } from "../theme.js";
import { ProviderMark } from "../thread/settings/engine-mark.js";
import { accentChoices, brandMark } from "../thread/settings/provider-brand.js";
import { ChoiceMenu } from "../ui/choice-menu.js";
import { AppText, Field, RowGroup, SectionLabel } from "../ui/primitives.js";
import { Symbol } from "../ui/symbol.js";

/** More than this and finding one by reading down the list is work. */
const searchableSources = 8;

/** The sheet's footer needs what its fields hold, so the state sits above both. */
export function useAddAccountForm(sources: readonly HarnessSourceDescriptor[]) {
  const [sourceId, setSourceId] = useState(sources[0]?.sourceId ?? "");
  const [values, setValues] = useState<Readonly<Record<string, string>>>(() =>
    addAccountInitialValues(sources[0]),
  );
  const [query, setQuery] = useState("");
  const [accent, setAccent] = useState<HarnessAccentColor | null>(null);
  // An address is only judged once the person has left it, so typing one out
  // doesn't flash an error at every keystroke on the way.
  const [touched, setTouched] = useState<ReadonlySet<string>>(new Set());
  const source = sources.find((candidate) => candidate.sourceId === sourceId) ?? sources[0];
  return {
    accent,
    chooseSource: (candidate: HarnessSourceDescriptor) => {
      if (candidate.sourceId === source?.sourceId) return;
      setSourceId(candidate.sourceId);
      setValues(addAccountInitialValues(candidate));
      setTouched(new Set());
    },
    complete: source !== undefined && addAccountComplete(source, values),
    query,
    set: (id: string, value: string) => setValues((current) => ({ ...current, [id]: value })),
    setAccent,
    setQuery,
    setTouched,
    source,
    sources,
    touched,
    values,
  };
}

export type AddAccountForm = ReturnType<typeof useAddAccountForm>;

function matches(query: string, ...words: readonly (string | undefined)[]): boolean {
  const text = words.filter(Boolean).join(" ").toLocaleLowerCase();
  return query
    .toLocaleLowerCase()
    .split(/\s+/u)
    .every((part) => text.includes(part));
}

/**
 * The list and the fields are rendered from the engine's own declaration, so a
 * new source reaches this sheet with no change here. What the chosen source
 * asks for opens under the group it stands in, in reach of the tap that chose it.
 */
export function AddAccountFields(props: {
  readonly form: AddAccountForm;
  readonly whereLabel: string;
}): ReactNode {
  const { form } = props;
  const { source, sources } = form;
  const fields = <SourceFields form={form} whereLabel={props.whereLabel} />;
  const accent = <AccentField accent={form.accent} onChange={form.setAccent} />;
  if (sources.length <= 1)
    return (
      <>
        {source?.detail ? (
          <AppText role="secondary" tone="muted">
            {source.detail}
          </AppText>
        ) : null}
        {fields}
        {accent}
      </>
    );
  const query = form.query.trim();
  // The chosen one stays in view: Continue must never act on something the search has hidden.
  const groups = groupSourcesByCategory(
    sources.filter(
      (candidate) =>
        candidate.sourceId === source?.sourceId ||
        matches(query, candidate.label, candidate.detail, candidate.sourceId),
    ),
  );
  return (
    <>
      <SectionLabel>Who should this account talk to?</SectionLabel>
      {sources.length > searchableSources ? (
        <Field
          input={{
            autoCapitalize: "none",
            autoCorrect: false,
            onChangeText: form.setQuery,
            placeholder: "Search providers",
            returnKeyType: "search",
            value: form.query,
          }}
          label="Search"
        />
      ) : null}
      {groups.map((group) => (
        <View key={group.kind} style={styles.sources}>
          {groups.length > 1 ? <SectionLabel>{group.label}</SectionLabel> : null}
          <RowGroup>
            {group.sources.map((candidate) => (
              <SourceRow
                key={candidate.sourceId}
                onPress={() => form.chooseSource(candidate)}
                selected={candidate.sourceId === source?.sourceId}
                source={candidate}
              />
            ))}
          </RowGroup>
          {group.sources.some(({ sourceId }) => sourceId === source?.sourceId) ? fields : null}
        </View>
      ))}
      {accent}
    </>
  );
}

function SourceRow(props: {
  readonly onPress: () => void;
  readonly selected: boolean;
  readonly source: HarnessSourceDescriptor;
}): ReactNode {
  const { selected, source } = props;
  return (
    <Pressable
      accessibilityRole="radio"
      accessibilityState={{ selected }}
      onPress={props.onPress}
      style={({ pressed }) => [styles.source, pressed && styles.pressed]}
    >
      <View style={styles.mark}>
        {brandMark(source.sourceId) === null ? (
          <Symbol
            name={source.kind === "compatible-endpoint" ? "server.rack" : "globe"}
            size={16}
            tint={color.muted}
          />
        ) : (
          <ProviderMark providerId={source.sourceId} size={17} tint={color.textSoft} />
        )}
      </View>
      <View style={styles.sourceText}>
        <AppText>{source.label}</AppText>
        {source.detail ? (
          <AppText role="secondary" tone="muted">
            {source.detail}
          </AppText>
        ) : null}
      </View>
      {selected ? <Symbol name="checkmark" size={15} tint={color.ember} /> : null}
    </Pressable>
  );
}

function SourceFields(props: {
  readonly form: AddAccountForm;
  readonly whereLabel: string;
}): ReactNode {
  const { form } = props;
  const { source } = form;
  if (source === undefined) return null;
  const server = source.kind === "compatible-endpoint";
  const address = addAccountAddressField(source);
  return source.fields.map((field) => {
    const trimmed = (form.values[field.id] ?? "").trim();
    const label = `${server && field === address ? "Address" : field.label}${
      field.required === false ? " (optional)" : ""
    }`;
    if (field.kind === "select")
      return <SelectField field={field} form={form} key={field.id} label={label} />;
    const problem =
      form.touched.has(field.id) && trimmed !== ""
        ? accountFieldProblem(source, field, trimmed)
        : null;
    const hint =
      problem ??
      (server && field === address
        ? `Opensteer connects from ${props.whereLabel}, so localhost is that computer.`
        : field.detail);
    const input = (
      <Field
        {...(hint === undefined ? {} : { hint })}
        input={{
          autoCapitalize: "none",
          autoCorrect: false,
          keyboardType: field.kind === "url" ? "url" : "default",
          onBlur: () => {
            if (trimmed === "") return;
            form.setTouched((current) => new Set(current).add(field.id));
            if (field.kind === "url" && serverAddressProblem(trimmed) === null)
              form.set(field.id, normalizeAccountUrl(source, trimmed));
          },
          onChangeText: (value) => form.set(field.id, value),
          placeholder: field.placeholder,
          spellCheck: false,
          value: form.values[field.id] ?? "",
        }}
        key={field.id}
        label={label}
      />
    );
    if (source.sourceId !== "acp-registry" || field.id !== "agent") return input;
    return (
      <View key={field.id} style={styles.sources}>
        {input}
        <RegistryAgents onChoose={(id) => form.set(field.id, id)} query={trimmed} />
      </View>
    );
  });
}

const agentsShown = 6;

/** The registry's agents that match what is typed, so nobody has to know an agent's id. */
function RegistryAgents(props: {
  readonly onChoose: (id: string) => void;
  readonly query: string;
}): ReactNode {
  if (acpAgents.some(({ id }) => id === props.query)) return null;
  const found = acpAgents
    .filter(({ id, name }) => matches(props.query, name, id))
    .slice(0, agentsShown);
  if (found.length === 0) return null;
  return (
    <RowGroup>
      {found.map(({ id, name }) => (
        <Pressable
          accessibilityRole="button"
          key={id}
          onPress={() => props.onChoose(id)}
          style={({ pressed }) => [styles.source, pressed && styles.pressed]}
        >
          <View style={styles.sourceText}>
            <AppText>{name}</AppText>
          </View>
        </Pressable>
      ))}
    </RowGroup>
  );
}

/** The colour that tells one account from another. Optional: a second tap takes it off. */
export function AccentField(props: {
  readonly accent: HarnessAccentColor | null;
  readonly onChange: (accent: HarnessAccentColor | null) => void;
}): ReactNode {
  return (
    <View style={styles.accent}>
      <AppText role="secondaryMedium" tone="soft">
        Color (optional)
      </AppText>
      <View style={styles.swatches}>
        {accentChoices.map(({ id, label, value }) => {
          const selected = props.accent === id;
          return (
            <Pressable
              accessibilityLabel={label}
              accessibilityRole="radio"
              accessibilityState={{ selected }}
              key={id}
              onPress={() => props.onChange(selected ? null : id)}
              style={styles.swatch}
            >
              <View style={[styles.ring, selected && { borderColor: value }]}>
                <View style={[styles.dot, { backgroundColor: value }]} />
              </View>
            </Pressable>
          );
        })}
      </View>
    </View>
  );
}

function SelectField(props: {
  readonly field: HarnessSourceField;
  readonly form: AddAccountForm;
  readonly label: string;
}): ReactNode {
  const { field, form, label } = props;
  const value = form.values[field.id] ?? "";
  const options = field.options ?? [];
  const blank = field.required === false ? "None" : "Choose…";
  return (
    <View style={styles.select}>
      <AppText role="secondaryMedium" tone="soft">
        {label}
      </AppText>
      <ChoiceMenu
        accessibilityLabel={label}
        choices={[
          ...(field.required === false && field.defaultValue === undefined
            ? [{ id: "", title: blank }]
            : []),
          ...options.map((option) => ({ id: option.value, title: option.label })),
        ]}
        label={options.find((option) => option.value === value)?.label ?? blank}
        onChoose={(next) => form.set(field.id, next)}
      />
      {field.detail ? (
        <AppText role="caption" tone="muted">
          {field.detail}
        </AppText>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  accent: { gap: space[4] },
  dot: { borderRadius: radius.full, height: 22, width: 22 },
  mark: { alignItems: "center", width: 20 },
  pressed: { backgroundColor: color.surfacePressed },
  // Room around the colour for its ring, whether or not it is drawn.
  ring: {
    alignItems: "center",
    borderColor: "transparent",
    borderRadius: radius.full,
    borderWidth: 2,
    height: 32,
    justifyContent: "center",
    width: 32,
  },
  select: { alignItems: "flex-start", gap: space[6] },
  source: {
    alignItems: "center",
    flexDirection: "row",
    gap: space[12],
    minHeight: touchTarget,
    paddingHorizontal: space[16],
    paddingVertical: space[10],
  },
  sourceText: { flex: 1, gap: space[2] },
  sources: { gap: space[8] },
  swatch: {
    alignItems: "center",
    height: touchTarget,
    justifyContent: "center",
    width: touchTarget,
  },
  // Each target's own room stands in for a gap, so the first colour sits on the column's edge.
  swatches: { flexDirection: "row", flexWrap: "wrap", marginLeft: -space[10] },
});
