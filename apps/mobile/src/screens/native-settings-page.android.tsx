import { Box, ModalBottomSheet, RNHostView, Row, Text, TextButton } from "@expo/ui/jetpack-compose";
import { fillMaxWidth, padding, weight } from "@expo/ui/jetpack-compose/modifiers";
import { isProductIcon } from "@opensteer/shared/productIcons";
import { SymbolView } from "expo-symbols";
import { useEffect, useState, type ReactNode } from "react";
import { color } from "../theme.js";
import { useStackedLayout } from "../ui/stacked-layout.js";
import { RowMarkIcon } from "../ui/integration-icon.js";
import { Symbol, type SymbolName } from "../ui/symbol.js";
import { androidMaterialSymbol } from "../ui/symbol-android.js";
import type { NativeSettingsPageProps, NativeSettingsRow } from "./native-settings-page.types.js";
import {
  ActionRow,
  Avatar,
  ChoiceRow,
  Footer,
  InputRow,
  LinkRow,
  MenuRow,
  NoteRow,
  PillRoom,
  PlaceholderRow,
  PrimaryButton,
  SectionHeader,
  SelectRow,
  SettingsHost,
  SettingsList,
  StatusRow,
  ThingToggleRow,
  ToggleRow,
  UnknownToggleRow,
} from "./settings-form-primitives.android.js";

export function NativeSettingsPage(props: NativeSettingsPageProps): ReactNode {
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set());
  // A sheet here is away as soon as it is no longer drawn.
  const onGone = props.sheet?.onGone;
  useEffect(() => onGone?.(), [onGone]);
  const action = props.sections
    .filter((section) => !section.collapsed || expanded.has(section.key))
    .flatMap((section) => section.rows)
    .find((row) => row.kind === "primary" && row.pinned);
  const list = (
    <SettingsList footer={action ? <Row_ row={action} /> : null}>
      {props.sheet ? null : <PillRoom />}
      {props.search ? (
        <InputRow
          label={props.search.prompt}
          onChange={props.search.onChange}
          value={props.search.value}
        />
      ) : null}
      {props.sections.map((section) => {
        const open = !section.collapsed || expanded.has(section.key);
        return [
          section.title ? (
            <SectionHeader
              key={`${section.key}:title`}
              title={section.title}
              {...(section.collapsed
                ? {
                    expanded: open,
                    onPress: () =>
                      setExpanded((current) => {
                        const next = new Set(current);
                        if (next.has(section.key)) next.delete(section.key);
                        else next.add(section.key);
                        return next;
                      }),
                  }
                : {})}
            />
          ) : null,
          ...(open
            ? section.rows
                .filter((row) => row !== action)
                .map((row) => <Row_ key={`${section.key}:${row.key}`} row={row} />)
            : []),
          open && section.footer ? (
            <Footer
              key={`${section.key}:footer`}
              link={section.footer.link ?? null}
              text={section.footer.text}
              tone={section.footer.tone}
            />
          ) : null,
        ];
      })}
    </SettingsList>
  );
  if (!props.sheet) return <SettingsHost>{list}</SettingsHost>;
  const sheet = props.sheet;
  // Part-way up, a sheet stands where the keyboard does: one to type in opens at its whole height.
  const typed = props.sections.some(({ rows }) => rows.some(({ kind }) => kind === "input"));
  return (
    <SettingsHost>
      <ModalBottomSheet
        containerColor={color.surfaceElevated}
        onDismissRequest={sheet.onClose}
        skipPartiallyExpanded={typed}
      >
        <Row
          verticalAlignment="center"
          horizontalArrangement="spaceBetween"
          modifiers={[fillMaxWidth(), padding(16, 0, 8, 4)]}
        >
          {/* The title takes the row's room and wraps; Close stays on screen. */}
          <Text color={color.text} modifiers={[weight(1)]} style={{ typography: "titleLarge" }}>
            {sheet.title}
          </Text>
          <TextButton onClick={sheet.onClose}>
            <Text>Close</Text>
          </TextButton>
        </Row>
        {list}
      </ModalBottomSheet>
    </SettingsHost>
  );
}

/** The sections of a page, for a form that draws its own header above them. */
export function NativeSettingsSections(props: {
  readonly sections: NativeSettingsPageProps["sections"];
}): ReactNode {
  return props.sections.map((section) => [
    section.title ? <SectionHeader key={`${section.key}:title`} title={section.title} /> : null,
    ...section.rows.map((row) => <Row_ key={`${section.key}:${row.key}`} row={row} />),
    section.footer ? (
      <Footer
        key={`${section.key}:footer`}
        link={section.footer.link ?? null}
        text={section.footer.text}
        tone={section.footer.tone}
      />
    ) : null,
  ]);
}

function Row_({ row }: { readonly row: NativeSettingsRow }): ReactNode {
  // At the largest sizes a row's mark takes a line of its own (`stacked-layout.ts`).
  const stacked = useStackedLayout();
  // As far in as a list item's own mark puts its name: a 24dp mark and the 16dp after it.
  if (row.inside)
    return (
      <Box modifiers={[fillMaxWidth(), padding(40, 0, 0, 0)]}>
        <Row_ row={{ ...row, inside: false }} />
      </Box>
    );
  switch (row.kind) {
    case "content":
      return (
        <RNHostView matchContents={{ vertical: true }} modifiers={[fillMaxWidth()]}>
          {row.content}
        </RNHostView>
      );
    case "chips":
      return (
        <ChoiceRow
          choices={row.choices}
          disabled={row.disabled}
          menu={row.menu}
          onChange={row.onChange}
          title={row.label}
          value={row.value}
          {...(row.thing
            ? {
                thing: {
                  detail: row.thing.detail,
                  lead: (
                    <Box modifiers={[]}>
                      <RNHostView matchContents>
                        <RowMarkIcon mark={row.thing.mark} size={28} />
                      </RNHostView>
                    </Box>
                  ),
                  leadAbove: stacked,
                  onPress: row.thing.onOpen,
                  quiet: row.thing.quiet,
                },
              }
            : {})}
        />
      );
    case "choice":
      return (
        <SelectRow
          detail={row.detail}
          disabled={row.disabled}
          multiple={row.multiple}
          onPress={row.onPress}
          selected={row.selected}
          spoken={row.spoken}
          title={row.label}
        />
      );
    case "text":
      if (row.role === "heading")
        return (
          <>
            <SectionHeader title={row.label} />
            {row.detail ? <NoteRow text={row.detail} /> : null}
          </>
        );
      if (row.role === "note") return <NoteRow text={row.label} />;
      return (
        <LinkRow
          {...rowAddress(row.addressIn)}
          detail={row.detail}
          lead={
            row.lead !== undefined ? (
              <RNHostView matchContents>{row.lead}</RNHostView>
            ) : row.initial === undefined ? null : (
              <Avatar initial={row.initial} />
            )
          }
          leadAbove={stacked}
          title={row.label}
          titleParts={row.labelParts}
        />
      );
    case "status":
      return (
        <StatusRow
          addressIn={row.addressIn}
          detail={row.detail}
          label={row.label}
          steps={row.steps}
          tone={row.tone}
        />
      );
    case "primary":
      return <PrimaryButton disabled={row.disabled} label={row.label} onPress={row.onPress} />;
    case "placeholder":
      return <PlaceholderRow label={row.label} />;
    case "toggle": {
      if (row.value === null) return <UnknownToggleRow detail={row.detail} title={row.label} />;
      const shared = {
        detail: row.detail,
        disabled: row.disabled,
        lead: row.mark ? (
          <Box modifiers={[]}>
            <RNHostView matchContents>
              <RowMarkIcon mark={row.mark} size={28} />
            </RNHostView>
          </Box>
        ) : null,
        onChange: row.onChange,
        title: row.label,
        value: row.value,
      };
      return row.more ? (
        <ThingToggleRow {...shared} {...row.more} />
      ) : (
        <ToggleRow {...shared} spoken={row.spoken} />
      );
    }
    case "input":
      return (
        <InputRow label={row.label} onChange={row.onChange} secure={row.secure} value={row.value} />
      );
    case "button": {
      const icon = row.mark ? (
        <RowMarkIcon mark={row.mark} size={28} />
      ) : (
        (row.lead ?? settingsSymbol(row.symbol))
      );
      const lead = icon ? (
        <Box modifiers={[]}>
          <RNHostView matchContents>{icon}</RNHostView>
        </Box>
      ) : null;
      if (row.actions?.length)
        return (
          <MenuRow
            {...rowAddress(row.addressIn)}
            actions={row.actions}
            destructive={row.destructive}
            detail={row.detail}
            disabled={row.disabled}
            lead={lead}
            onPress={row.onPress}
            title={row.label}
          />
        );
      // A bare action reads as one; a row about a thing reads as that thing.
      if (
        row.expanded === undefined &&
        row.detail === undefined &&
        row.value === undefined &&
        row.acts === undefined &&
        row.opens !== true &&
        lead === null
      )
        return (
          <ActionRow
            destructive={row.destructive}
            disabled={row.disabled}
            label={row.label}
            onPress={row.onPress}
          />
        );
      return (
        <LinkRow
          {...rowAddress(row.addressIn)}
          destructive={row.destructive}
          detail={row.detail}
          detailTone={row.tone}
          expanded={row.expanded}
          disabled={row.disabled}
          lead={lead}
          oneLine={row.oneLine}
          onPress={row.onPress}
          spoken={row.spoken}
          title={row.label}
          trailing={
            row.acts === undefined ? (
              row.value
            ) : (
              <Text color={color.ember} style={{ typography: "labelLarge" }}>
                {row.acts}
              </Text>
            )
          }
        />
      );
    }
  }
}

/** A row's `addressIn` as the row's lines name them. */
function rowAddress(addressIn: "label" | "detail" | undefined): {
  readonly addressIn?: "title" | "detail";
} {
  return addressIn === undefined ? {} : { addressIn: addressIn === "label" ? "title" : "detail" };
}

/**
 * A row's lead in the platform's own icon set. Every system name has a Material
 * Symbol (`symbol-android.ts`), so every row of a list leads with a glyph of the
 * same size and stroke and their titles line up on one edge. Stroke art from the
 * composer would sit beside them at a different weight, so a page of Settings
 * draws the Material glyph even for a name that has art.
 */
function settingsSymbol(name: SymbolName | undefined) {
  if (name === undefined) return null;
  if (isProductIcon(name)) return <Symbol name={name} size={24} tint={color.muted} />;
  return (
    <SymbolView name={{ android: androidMaterialSymbol[name] }} size={24} tintColor={color.muted} />
  );
}
