import {
  idleCompactionTitle,
  idleCompactionChoices,
  idleCompactionHelp,
  usageLimitRecoverySettingHelp,
  usageLimitRecoverySettingTitle,
} from "@opensteer/client/host";
import {
  Box,
  Button,
  Column,
  IconButton,
  LinearProgressIndicator,
  RNHostView,
  Row,
  Switch,
  Text,
  TextButton,
} from "@expo/ui/jetpack-compose";
import {
  background,
  clip,
  fillMaxWidth,
  padding,
  semantics,
  Shapes,
  size,
  weight,
} from "@expo/ui/jetpack-compose/modifiers";
import {
  backgroundModelRows,
  backgroundModelsFileError,
  backgroundModelsTitle,
  notUsedForBackgroundWork,
} from "@opensteer/client/host";
import { SymbolView } from "expo-symbols";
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
  AccountModel,
  AccountRow,
  AccountUsage,
  AiSettingsAccounts,
} from "./settings-ai-accounts.js";
import type {
  AiEngineStatus,
  BackgroundModelsForm,
  SettingsFormProps,
} from "./settings-form.types.js";

export function AiSettingsForm(
  props: Pick<
    SettingsFormProps,
    | "defaultModel"
    | "idleCompaction"
    | "modelAccess"
    | "usageLimitRecovery"
    | "page"
    | "onChooseModel"
    | "onSetUpAi"
    | "backgroundModels"
  > & { readonly aiAccounts?: AiSettingsAccounts | null | undefined },
): ReactNode {
  return (
    <>
      <Section>
        <LinkRow onPress={() => props.onChooseModel?.()} title="Choose account and model" />
        {props.onSetUpAi && !props.aiAccounts?.addRefused ? (
          <LinkRow onPress={() => props.onSetUpAi?.()} title="Add an AI" />
        ) : null}
      </Section>
      {props.aiAccounts ? (
        <Accounts
          form={props.aiAccounts}
          notUsedForBackground={props.backgroundModels?.view?.excludedAccounts ?? []}
        />
      ) : null}
      {props.defaultModel ? <DefaultModel setting={props.defaultModel} /> : null}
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
  readonly form: AiSettingsAccounts;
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
      <Computer form={form} />
      {form.addRefused === null ? null : (
        <Section>
          <LinkRow detail={form.addRefused} title="Add account" />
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

/** Whose accounts these are, how that computer is, and the way to another one. */
function Computer({ form }: { readonly form: AiSettingsAccounts }): ReactNode {
  const computer = form.computer ?? null;
  if (computer === null && form.locations.length === 0) return null;
  return (
    <Section>
      {form.locations.length === 0 ? (
        computer === null ? null : (
          <LinkRow title={computer.name} />
        )
      ) : (
        <ChoiceRow
          choices={form.locations.map((location) => ({
            value: location.id,
            label: location.title,
          }))}
          onChange={form.onChooseLocation}
          title="Computer"
          value={form.locationId ?? ""}
        />
      )}
      {computer === null ? null : (
        <LinkRow
          detail={computer.refreshing ? "Checking…" : computer.status}
          disabled={!computer.refreshable}
          onPress={() => computer.onRefreshAll()}
          title="Refresh all"
        />
      )}
      {form.onAddComputer === undefined ? null : form.addComputerRefused ? (
        <LinkRow detail={form.addComputerRefused} title="Add a computer" />
      ) : (
        <LinkRow onPress={() => form.onAddComputer?.()} title="Add a computer" />
      )}
    </Section>
  );
}

/**
 * An engine's version over its state, with the one step that moves it on;
 * then why updating matters for its models and how to do it by hand.
 */
function EngineStatusRows(props: {
  readonly driverKind: string;
  readonly form: AiSettingsAccounts;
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
  readonly form: AiSettingsAccounts;
  readonly notUsedForBackground: boolean;
  readonly row: AccountRow;
}): ReactNode {
  const { form, row } = props;
  const blocked = form.busyId !== null;
  const title = row.isDefault ? `${row.name} · Default` : row.name;
  const detail =
    [row.line, props.notUsedForBackground ? notUsedForBackgroundWork : null]
      .filter((line) => line !== null)
      .join("\n") || null;
  const primary = row.primary;
  const lead = row.accent ? (
    <Box modifiers={[size(10, 10), clip(Shapes.Circle), background(row.accent)]} />
  ) : null;
  return (
    <>
      {row.menu.length > 0 ? (
        <MenuRow
          actions={row.menu.map((action) => ({
            label: action.label,
            destructive: action.id === "remove",
            onPress: () => form.onAction(row.id, action),
          }))}
          detail={detail ?? undefined}
          disabled={blocked}
          lead={lead}
          title={title}
        />
      ) : (
        <LinkRow detail={detail} lead={lead} title={title} />
      )}
      {(row.usage ?? []).map((usage) => (
        <UsageMeter key={usage.label} usage={usage} />
      ))}
      {/* The one thing this account needs stands in the open, never behind its menu. */}
      {primary === null ? null : (
        <Row modifiers={[padding(16, 0, 16, 8)]}>
          {primary.id === "sign-in" ? (
            <Button
              colors={{ containerColor: color.ember, contentColor: color.inkOnEmber }}
              enabled={!blocked}
              modifiers={[semantics({ contentDescription: `${primary.label}: ${row.name}` })]}
              onClick={() => form.onAction(row.id, primary)}
            >
              <Text>{primary.label}</Text>
            </Button>
          ) : (
            <TextButton
              enabled={!blocked}
              modifiers={[semantics({ contentDescription: `${primary.label}: ${row.name}` })]}
              onClick={() => form.onAction(row.id, primary)}
            >
              <Text color={color.ember}>
                {form.busyId === row.id && primary.id === "refresh-models"
                  ? "Checking…"
                  : primary.label}
              </Text>
            </TextButton>
          )}
        </Row>
      )}
      {row.models ? (
        <>
          <LinkRow
            expanded={row.models.expanded}
            onPress={row.models.onToggle}
            title={row.models.label}
          />
          {row.models.rows.map((model) => (
            <ModelRow key={model.key} model={model} />
          ))}
          {row.models.more === null ? null : (
            <ActionRow label={row.models.more.label} onPress={row.models.more.onPress} />
          )}
        </>
      ) : null}
    </>
  );
}

/** A model: a star to keep it close, and a switch for whether the picker lists it. */
function ModelRow({ model }: { readonly model: AccountModel }): ReactNode {
  return (
    <LinkRow
      detail={model.detail}
      title={model.name}
      trailing={
        <Row horizontalArrangement={{ spacedBy: 4 }} verticalAlignment="center">
          {/* The star has one drawing here, so a favorite's also stands on a plate. */}
          <IconButton
            {...(model.favorite ? { colors: { containerColor: color.surfaceRaised } } : {})}
            modifiers={[
              semantics({
                contentDescription: model.favorite
                  ? `Remove ${model.name} from favorites`
                  : `Add ${model.name} to favorites`,
              }),
            ]}
            onClick={() => model.onFavorite(!model.favorite)}
          >
            <RNHostView matchContents>
              <SymbolView
                accessibilityElementsHidden
                importantForAccessibility="no-hide-descendants"
                name={{ android: "star" }}
                size={24}
                tintColor={model.favorite ? color.amber : color.muted}
              />
            </RNHostView>
          </IconButton>
          <Switch
            colors={{ checkedTrackColor: color.ember, checkedThumbColor: color.inkOnEmber }}
            modifiers={[semantics({ contentDescription: `Show ${model.name}` })]}
            onCheckedChange={model.onShow}
            value={model.shown}
          />
        </Row>
      }
    />
  );
}

/** One limit of a plan: a bar of what is left, and when it fills again. */
function UsageMeter({ usage }: { readonly usage: AccountUsage }): ReactNode {
  return (
    <Column
      modifiers={[
        fillMaxWidth(),
        padding(16, 2, 16, 10),
        semantics({ contentDescription: `${usage.label}, ${usage.detail}` }),
      ]}
      verticalArrangement={{ spacedBy: 6 }}
    >
      <Row horizontalArrangement={{ spacedBy: 8 }} modifiers={[fillMaxWidth()]}>
        <Text color={color.textSoft} modifiers={[weight(1)]} style={{ typography: "bodySmall" }}>
          {usage.label}
        </Text>
        <Text color={usage.low ? color.amber : color.muted} style={{ typography: "bodySmall" }}>
          {usage.detail}
        </Text>
      </Row>
      <LinearProgressIndicator
        color={usage.low ? color.amber : color.green}
        modifiers={[fillMaxWidth()]}
        progress={usage.left}
        trackColor={color.surfaceRaised}
      />
    </Column>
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

function DefaultModel({ setting }: { setting: NonNullable<SettingsFormProps["defaultModel"]> }) {
  return (
    <Section footer={setting.note}>
      <ChoiceRow
        choices={setting.choices}
        disabled={setting.saving}
        onChange={setting.choose}
        title={setting.title}
        value={setting.value}
      />
      <ErrorText detail={setting.error} />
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
