import {
  idleCompactionTitle,
  idleCompactionChoices,
  idleCompactionHelp,
} from "@opensteer/client/host";
import { Text, TextButton } from "@expo/ui/jetpack-compose";
import {
  backgroundModelRows,
  backgroundModelsFileError,
  backgroundModelsNote,
  backgroundModelsTitle,
  notUsedForBackgroundWork,
} from "@opensteer/client/host";
import type { ReactNode } from "react";
import { color } from "../theme.js";
import {
  ActionRow,
  ChoiceRow,
  ErrorText,
  Footer,
  LinkRow,
  MenuRow,
  NoteRow,
  PlaceholderRow,
  Section,
  SelectRow,
  ToggleRow,
} from "./settings-form-primitives.android.js";
import type {
  AiAccountRow,
  AiAccountsForm,
  AiEngineAccounts,
  AiEngineInstallation,
  BackgroundModelsForm,
  SettingsFormProps,
} from "./settings-form.types.js";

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
      <Section>
        <LinkRow onPress={() => props.onChooseModel?.()} title="Choose account and model" />
        {props.onSetUpAi ? (
          <LinkRow onPress={() => props.onSetUpAi?.()} title="Set up AI plans" />
        ) : null}
      </Section>
      {props.aiAccounts ? (
        <Accounts
          form={props.aiAccounts}
          notUsedForBackground={props.backgroundModels?.view?.excludedAccounts ?? []}
        />
      ) : null}
      {props.modelAccess ? <ModelAccess state={props.modelAccess} /> : null}
      {props.backgroundModels ? <BackgroundModels form={props.backgroundModels} /> : null}
      {props.idleCompaction ? (
        <Section title={idleCompactionTitle} footer={idleCompactionHelp}>
          {/* One radio option per row: TalkBack hears a single selectable node, its state and
              its description, rather than a row and a radio button inside it. */}
          {idleCompactionChoices.map((choice) => (
            <SelectRow
              key={choice.value}
              detail={choice.description}
              disabled={props.idleCompaction?.pending}
              onPress={() => props.idleCompaction?.save({ mode: choice.value })}
              selected={props.idleCompaction?.policy.mode === choice.value}
              title={choice.label}
            />
          ))}
          <ErrorText detail={props.idleCompaction.error} />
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
          <LinkRow detail={form.confirmation} title="Done" />
        </Section>
      )}
      {form.line === null ? null : (
        <Footer link={form.line.link ?? null} text={form.line.text} tone={form.line.tone} />
      )}
      {form.locations.length === 0 ? null : (
        <Section>
          <ChoiceRow
            choices={form.locations.map((location) => ({
              value: location.id,
              label: location.title,
            }))}
            onChange={form.onChooseLocation}
            title="Computer"
            value={form.locationId ?? ""}
          />
        </Section>
      )}
      {form.groups.map((group) => (
        <Section key={group.driverKind} title={group.name}>
          {group.installation ? (
            <InstallationRows form={form} group={group} installation={group.installation} />
          ) : null}
          {group.rows.map((row) => (
            <AccountRowView
              form={form}
              key={row.id}
              notUsedForBackground={notUsedForBackground.includes(row.id)}
              row={row}
            />
          ))}
          {group.empty === null ? null : <NoteRow text={group.empty} />}
          {group.addable ? (
            <ActionRow
              disabled={form.busyId !== null || group.installation?.busy === true}
              label="Add account"
              onPress={() => form.onAdd(group.driverKind)}
            />
          ) : null}
          {group.installation?.automatic ? (
            <ToggleRow
              detail={group.installation.automatic.description}
              disabled={!group.installation.automatic.changeable || form.busyId !== null}
              onChange={(enabled) => form.onAutomaticUpdates(group.driverKind, enabled)}
              title="Update automatically"
              value={group.installation.automatic.enabled}
            />
          ) : null}
        </Section>
      ))}
    </>
  );
}

/**
 * The engine's version and its state with the one action that moves it on,
 * then why updating matters for its models and the command to run by hand.
 */
function InstallationRows(props: {
  readonly form: AiAccountsForm;
  readonly group: AiEngineAccounts;
  readonly installation: AiEngineInstallation;
}): ReactNode {
  const { form, group, installation } = props;
  const { action, manualCommand } = installation;
  const blocked = form.busyId !== null;
  return (
    <>
      <LinkRow
        detail={installation.detail || null}
        detailTone={installation.tone === "bad" ? "attention" : undefined}
        title={installation.title}
        trailing={
          action ? (
            <TextButton
              enabled={!blocked}
              onClick={() => form.onEngineAction(group.driverKind, action.kind)}
            >
              <Text color={installation.tone === "bad" ? color.red : color.ember}>
                {action.label}
              </Text>
            </TextButton>
          ) : null
        }
      />
      {installation.modelHint === null ? null : <NoteRow text={installation.modelHint} />}
      {manualCommand === null ? null : (
        <LinkRow
          detail={manualCommand.command}
          title={manualCommand.lead}
          trailing={
            <TextButton onClick={() => form.onCopyCommand(manualCommand.command)}>
              <Text color={color.ember}>Copy</Text>
            </TextButton>
          }
        />
      )}
    </>
  );
}

function AccountRowView(props: {
  readonly form: AiAccountsForm;
  readonly notUsedForBackground: boolean;
  readonly row: AiAccountRow;
}): ReactNode {
  const { form, row } = props;
  const blocked = form.busyId !== null;
  const title = row.isDefault ? `${row.name} · Default` : row.name;
  const detail =
    [row.line, props.notUsedForBackground ? notUsedForBackgroundWork : null]
      .filter((line) => line !== null)
      .join("\n") || null;
  const primary = row.primary;
  const onPrimary = () => primary && form.onAction(row.id, primary);
  if (row.menu.length > 0)
    return (
      <MenuRow
        actions={[
          ...(primary ? [{ label: primary.label, onPress: onPrimary }] : []),
          ...row.menu.map((action) => ({
            label: action.label,
            destructive: action.id === "remove",
            onPress: () => form.onAction(row.id, action),
          })),
        ]}
        detail={detail ?? undefined}
        disabled={blocked}
        title={title}
      />
    );
  return (
    <LinkRow
      detail={detail}
      title={title}
      trailing={
        primary ? (
          <TextButton enabled={!blocked} onClick={onPrimary}>
            <Text
              color={
                row.attention === "bad"
                  ? color.red
                  : row.attention === "warn"
                    ? color.amber
                    : color.ember
              }
            >
              {form.busyId === row.id && primary.id === "refresh-models"
                ? "Checking…"
                : primary.label}
            </Text>
          </TextButton>
        ) : null
      }
    />
  );
}

function BackgroundModels({ form }: { readonly form: BackgroundModelsForm }): ReactNode {
  const view = form.view;
  const fileError = view ? backgroundModelsFileError(view) : null;
  return (
    <Section footer={backgroundModelsNote} title={backgroundModelsTitle}>
      {view ? (
        backgroundModelRows(view).map((row) => (
          <LinkRow detail={row.detail} key={row.role} title={row.title} />
        ))
      ) : form.line ? (
        <Footer link={form.line.link ?? null} text={form.line.text} tone={form.line.tone} />
      ) : (
        <PlaceholderRow label="Not loaded yet" />
      )}
      <ErrorText detail={fileError} />
    </Section>
  );
}

function ModelAccess({ state }: { state: NonNullable<SettingsFormProps["modelAccess"]> }) {
  return (
    <Section title="Model access" footer={state.note}>
      {state.editing ? (
        <MenuRow
          title="Add provider or model"
          actions={state.choices.map((c) => ({
            label: c.label,
            onPress: () => state.add(c.value),
          }))}
          disabled={state.saving || !state.choices.length}
        />
      ) : (
        <LinkRow title={state.title} detail={state.editLabel} onPress={state.edit} />
      )}
      {state.entries.map((entry) =>
        state.editing ? (
          <ActionRow
            key={entry.label}
            label={`Remove ${entry.label}`}
            disabled={state.saving}
            onPress={entry.remove}
          />
        ) : (
          <LinkRow key={entry.label} title={entry.label} />
        ),
      )}
      {state.editing ? (
        <>
          <ActionRow
            label="Save"
            disabled={state.saving || !state.entries.length}
            onPress={state.save}
          />
          <ActionRow label="Cancel" disabled={state.saving} onPress={state.cancel} />
          {state.reset ? (
            <ActionRow label="Allow all" disabled={state.saving} onPress={state.reset} />
          ) : null}
        </>
      ) : null}
      <ErrorText detail={state.error} />
    </Section>
  );
}
