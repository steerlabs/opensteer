import {
  idleCompactionTitle,
  idleCompactionChoices,
  idleCompactionHelp,
} from "@opensteer/client/host";
import {
  Button,
  HStack,
  Menu,
  Picker,
  Section,
  Spacer,
  Text,
  Toggle,
  VStack,
} from "@expo/ui/swift-ui";
import {
  accessibilityHint,
  accessibilityLabel,
  accessibilityAddTraits,
  buttonStyle,
  disabled,
  frame,
  labelStyle,
  font,
  foregroundStyle,
  pickerStyle,
  tag,
  textSelection,
} from "@expo/ui/swift-ui/modifiers";
import {
  backgroundModelRows,
  backgroundModelsFileError,
  backgroundModelsNote,
  backgroundModelsTitle,
  notUsedForBackgroundWork,
} from "@opensteer/client/host";
import type { ReactNode } from "react";
import { color, touchTarget } from "../theme.js";
import { ErrorText, LineFooter, Lines, PlaceholderRow } from "./settings-form-primitives.ios.js";
import type {
  AiAccountRow,
  AiAccountsForm,
  AiEngineAccounts,
  AiEngineInstallation,
  BackgroundModelsForm,
  SettingsFormProps,
} from "./settings-form.types.js";
const secondary = foregroundStyle({ type: "hierarchical", style: "secondary" });
const footnote = font({ textStyle: "footnote" });
export function AiSettingsForm(
  props: Pick<
    SettingsFormProps,
    | "idleCompaction"
    | "modelAccess"
    | "aiAccounts"
    | "page"
    | "onChooseModel"
    | "onSetUpAi"
    | "backgroundModels"
  >,
): ReactNode {
  return (
    <>
      <Button label="Choose account and model" onPress={() => props.onChooseModel?.()} />
      {props.onSetUpAi ? (
        <Button label="Set up AI plans" onPress={() => props.onSetUpAi?.()} />
      ) : null}
      {props.aiAccounts ? (
        <Accounts
          form={props.aiAccounts}
          notUsedForBackground={props.backgroundModels?.view?.excludedAccounts ?? []}
        />
      ) : null}
      {props.modelAccess ? <ModelAccess state={props.modelAccess} /> : null}
      {props.backgroundModels ? <BackgroundModels form={props.backgroundModels} /> : null}
      {props.idleCompaction ? (
        <Section title={idleCompactionTitle}>
          {idleCompactionChoices.map((choice) => (
            <VStack key={choice.value} alignment="leading" spacing={2}>
              <Button
                label={`${props.idleCompaction?.policy.mode === choice.value ? "✓ " : ""}${choice.label}`}
                modifiers={[
                  disabled(props.idleCompaction!.pending),
                  ...(props.idleCompaction?.policy.mode === choice.value
                    ? [accessibilityAddTraits(["isSelected"])]
                    : []),
                ]}
                onPress={() => props.idleCompaction?.save({ mode: choice.value })}
              />
              <Text modifiers={[secondary, footnote]}>{choice.description}</Text>
            </VStack>
          ))}
          <Text modifiers={[secondary, footnote]}>{idleCompactionHelp}</Text>
          {props.idleCompaction.error ? <ErrorText detail={props.idleCompaction.error} /> : null}
        </Section>
      ) : null}
    </>
  );
}

function Accounts({
  form,
  notUsedForBackground,
}: {
  readonly form: AiAccountsForm;
  readonly notUsedForBackground: readonly string[];
}): ReactNode {
  return (
    <>
      {form.confirmation === null ? null : (
        <Section>
          <Lines detail={form.confirmation} title="Done" />
        </Section>
      )}
      {form.line === null ? null : (
        <Section>
          <LineFooter footer={form.line} />
        </Section>
      )}
      {form.locations.length === 0 ? null : (
        <Section>
          <Picker
            label="Computer"
            modifiers={[pickerStyle("menu")]}
            onSelectionChange={(id: string) => form.onChooseLocation(id)}
            selection={form.locationId ?? ""}
          >
            {form.locations.map((location) => (
              <Text key={location.id} modifiers={[tag(location.id)]}>
                {location.title}
              </Text>
            ))}
          </Picker>
        </Section>
      )}
      {form.groups.map((group) => (
        <Section key={group.driverKind} title={group.name}>
          {group.installation ? (
            <InstallationView form={form} group={group} installation={group.installation} />
          ) : null}
          {group.rows.map((row) => (
            <AccountRowView
              form={form}
              key={row.id}
              notUsedForBackground={notUsedForBackground.includes(row.id)}
              row={row}
            />
          ))}
          {group.empty === null ? null : (
            <Text modifiers={[secondary, footnote]}>{group.empty}</Text>
          )}
          {group.addable ? (
            <Button
              label="Add account"
              modifiers={[disabled(form.busyId !== null || group.installation?.busy === true)]}
              onPress={() => form.onAdd(group.driverKind)}
            />
          ) : null}
          {group.installation?.automatic ? (
            <VStack alignment="leading" spacing={2}>
              <Toggle
                isOn={group.installation.automatic.enabled}
                label="Update automatically"
                modifiers={[
                  accessibilityLabel(`Update ${group.name} automatically`),
                  accessibilityHint(group.installation.automatic.description),
                  disabled(!group.installation.automatic.changeable || form.busyId !== null),
                ]}
                onIsOnChange={(enabled) => form.onAutomaticUpdates(group.driverKind, enabled)}
              />
              <Text modifiers={[secondary, footnote]}>
                {group.installation.automatic.description}
              </Text>
            </VStack>
          ) : null}
        </Section>
      ))}
    </>
  );
}

const toneColor: Record<AiEngineInstallation["tone"], string> = {
  bad: color.red,
  ok: color.green,
  quiet: color.muted,
  warn: color.ember,
};

/**
 * The engine's version and its state with the one action that moves it on,
 * then why updating matters for its models and the command to run by hand.
 */
function InstallationView(props: {
  readonly form: AiAccountsForm;
  readonly group: AiEngineAccounts;
  readonly installation: AiEngineInstallation;
}): ReactNode {
  const { form, group, installation } = props;
  const { action, manualCommand } = installation;
  return (
    <VStack alignment="leading" spacing={8}>
      <HStack alignment="center" spacing={12}>
        <Lines
          detail={installation.detail || null}
          detailColor={toneColor[installation.tone]}
          title={installation.title}
        />
        <Spacer />
        {action ? (
          <Button
            label={action.label}
            modifiers={[
              buttonStyle("borderless"),
              accessibilityLabel(`${action.label} ${group.name}`),
              disabled(form.busyId !== null),
            ]}
            onPress={() => form.onEngineAction(group.driverKind, action.kind)}
          />
        ) : null}
      </HStack>
      {installation.modelHint === null ? null : (
        <Text modifiers={[secondary, footnote]}>{installation.modelHint}</Text>
      )}
      {manualCommand === null ? null : (
        <VStack alignment="leading" spacing={4}>
          <Text modifiers={[secondary, footnote]}>{manualCommand.lead}</Text>
          <HStack alignment="center" spacing={8}>
            <Text
              modifiers={[
                font({ textStyle: "footnote", design: "monospaced" }),
                foregroundStyle(color.textSoft),
                textSelection(true),
              ]}
            >
              {manualCommand.command}
            </Text>
            <Spacer />
            <Button
              label="Copy"
              modifiers={[
                buttonStyle("borderless"),
                labelStyle("iconOnly"),
                frame({ minHeight: touchTarget, minWidth: touchTarget }),
                accessibilityLabel("Copy command"),
              ]}
              onPress={() => form.onCopyCommand(manualCommand.command)}
              systemImage="doc.on.doc"
            />
          </HStack>
        </VStack>
      )}
    </VStack>
  );
}

function AccountRowView(props: {
  readonly form: AiAccountsForm;
  readonly notUsedForBackground: boolean;
  readonly row: AiAccountRow;
}): ReactNode {
  const { form, row } = props;
  const blocked = form.busyId !== null;
  const lineTone =
    row.attention === "bad"
      ? foregroundStyle(color.red)
      : row.attention === "warn"
        ? foregroundStyle(color.amber)
        : secondary;
  return (
    <HStack alignment="center" spacing={12}>
      <VStack alignment="leading" spacing={2}>
        <HStack alignment="firstTextBaseline" spacing={8}>
          <Text modifiers={[font({ textStyle: "body" }), foregroundStyle(color.text)]}>
            {row.name}
          </Text>
          {row.isDefault ? <Text modifiers={[secondary, footnote]}>Default</Text> : null}
          {props.notUsedForBackground ? (
            <Text modifiers={[secondary, footnote]}>{notUsedForBackgroundWork}</Text>
          ) : null}
        </HStack>
        {row.line === null ? null : <Text modifiers={[lineTone, footnote]}>{row.line}</Text>}
      </VStack>
      <Spacer />
      {row.primary ? (
        <Button
          label={
            form.busyId === row.id && row.primary.id === "refresh-models"
              ? "Checking…"
              : row.primary.label
          }
          modifiers={[buttonStyle("borderless"), disabled(blocked)]}
          onPress={() => row.primary && form.onAction(row.id, row.primary)}
        />
      ) : null}
      {row.menu.length === 0 ? null : (
        <Menu
          label="More"
          modifiers={[
            buttonStyle("borderless"),
            labelStyle("iconOnly"),
            frame({ minHeight: touchTarget, minWidth: touchTarget }),
            accessibilityLabel(`More for ${row.name}`),
            disabled(blocked),
          ]}
          systemImage="ellipsis"
        >
          {row.menu.map((action) => (
            <Button
              key={action.id}
              label={action.label}
              onPress={() => form.onAction(row.id, action)}
              role={action.id === "remove" ? "destructive" : "default"}
            />
          ))}
        </Menu>
      )}
    </HStack>
  );
}

function BackgroundModels({ form }: { readonly form: BackgroundModelsForm }): ReactNode {
  const view = form.view;
  const fileError = view ? backgroundModelsFileError(view) : null;
  return (
    <Section title={backgroundModelsTitle}>
      {view ? (
        backgroundModelRows(view).map((row) => (
          <Lines detail={row.detail} key={row.role} title={row.title} />
        ))
      ) : form.line ? (
        <LineFooter footer={form.line} />
      ) : (
        <PlaceholderRow label="Not loaded yet" />
      )}
      {fileError ? <ErrorText detail={fileError} /> : null}
      <Text modifiers={[secondary, footnote]}>{backgroundModelsNote}</Text>
    </Section>
  );
}

function ModelAccess({ state }: { state: NonNullable<SettingsFormProps["modelAccess"]> }) {
  return (
    <Section title="Model access">
      {state.editing ? (
        <Menu
          label="Add provider or model"
          modifiers={[disabled(state.saving || !state.choices.length)]}
        >
          {state.choices.map((c) => (
            <Button key={c.value} label={c.label} onPress={() => state.add(c.value)} />
          ))}
        </Menu>
      ) : (
        <Button label={state.title} onPress={state.edit} />
      )}
      {state.entries.map((entry) =>
        state.editing ? (
          <Button
            key={entry.label}
            label={`Remove ${entry.label}`}
            modifiers={[disabled(state.saving)]}
            onPress={entry.remove}
          />
        ) : (
          <Text key={entry.label}>{entry.label}</Text>
        ),
      )}
      {state.editing ? (
        <>
          <Button
            label="Save"
            modifiers={[disabled(state.saving || !state.entries.length)]}
            onPress={state.save}
          />
          <Button label="Cancel" modifiers={[disabled(state.saving)]} onPress={state.cancel} />
          {state.reset ? (
            <Button label="Allow all" modifiers={[disabled(state.saving)]} onPress={state.reset} />
          ) : null}
        </>
      ) : null}
      <Text modifiers={[secondary, footnote]}>{state.note}</Text>
      {state.error ? <ErrorText detail={state.error} /> : null}
    </Section>
  );
}
