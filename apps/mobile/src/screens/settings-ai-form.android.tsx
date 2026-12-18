import {
  idleCompactionTitle,
  idleCompactionChoices,
  idleCompactionHelp,
  usageLimitRecoverySettingHelp,
  usageLimitRecoverySettingTitle,
} from "@opensteer/client/host";
import { Text, TextButton } from "@expo/ui/jetpack-compose";
import { semantics } from "@expo/ui/jetpack-compose/modifiers";
import {
  backgroundModelRows,
  backgroundModelsFileError,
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
  AiEngineStatus,
  BackgroundModelsForm,
  SettingsFormProps,
} from "./settings-form.types.js";

export function AiSettingsForm(
  props: Pick<
    SettingsFormProps,
    | "idleCompaction"
    | "modelAccess"
    | "usageLimitRecovery"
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
      {props.usageLimitRecovery ? (
        <Section title="Usage limits" footer={usageLimitRecoverySettingHelp}>
          <ToggleRow
            disabled={props.usageLimitRecovery.pending}
            onChange={(autoResume) => props.usageLimitRecovery?.save({ autoResume })}
            title={usageLimitRecoverySettingTitle}
            value={props.usageLimitRecovery.policy.autoResume}
          />
          <ErrorText detail={props.usageLimitRecovery.error} />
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
          <EngineStatusRows driverKind={group.driverKind} form={form} status={group.status} />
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
              disabled={form.busyId !== null || group.status.busy}
              label="Add account"
              onPress={() => form.onAdd(group.driverKind)}
            />
          ) : null}
        </Section>
      ))}
      {form.installable.length === 0 ? null : (
        <Section title="Engines you can install">
          {form.installable.map((engine) => (
            <EngineStatusRows
              driverKind={engine.driverKind}
              form={form}
              key={engine.driverKind}
              status={engine.status}
            />
          ))}
        </Section>
      )}
      {form.automaticUpdates ? (
        <Section>
          <ToggleRow
            detail={form.automaticUpdates.description}
            disabled={!form.automaticUpdates.changeable || form.busyId !== null}
            onChange={form.onAutomaticUpdates}
            title={form.automaticUpdates.title}
            value={form.automaticUpdates.enabled}
          />
        </Section>
      ) : null}
    </>
  );
}

/**
 * An engine's version over its state, with the one step that moves it on;
 * then why updating matters for its models and how to do it by hand.
 */
function EngineStatusRows(props: {
  readonly driverKind: string;
  readonly form: AiAccountsForm;
  readonly status: AiEngineStatus;
}): ReactNode {
  const { driverKind, form, status } = props;
  const { action, manual } = status;
  const blocked = form.busyId !== null;
  return (
    <>
      <LinkRow
        detail={status.detail}
        detailTone={status.tone === "bad" ? "attention" : undefined}
        title={status.title}
        trailing={
          action ? (
            <TextButton
              enabled={!blocked}
              modifiers={[semantics({ contentDescription: action.accessibilityLabel })]}
              onClick={() => form.onEngineAction(driverKind, action.kind)}
            >
              <Text color={status.tone === "bad" ? color.red : color.ember}>{action.label}</Text>
            </TextButton>
          ) : null
        }
      />
      {status.modelHint === null ? null : <NoteRow text={status.modelHint} />}
      {manual?.command ? (
        <LinkRow
          detail={manual.command}
          title={manual.lead}
          trailing={
            <TextButton
              modifiers={[semantics({ contentDescription: "Copy command" })]}
              onClick={() => manual.command && form.onCopyCommand(manual.command)}
            >
              <Text color={color.ember}>Copy</Text>
            </TextButton>
          }
        />
      ) : manual?.url ? (
        <LinkRow
          detail={manual.lead}
          onPress={() => manual.url && form.onOpenGuide(manual.url)}
          title={manual.title}
        />
      ) : manual ? (
        // Only the tool that installed it can update it, and this says which.
        <NoteRow text={manual.lead} />
      ) : null}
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
    <Section footer={form.note} title={backgroundModelsTitle}>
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
