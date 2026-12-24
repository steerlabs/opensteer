import {
  Box,
  Button,
  Checkbox,
  CircularProgressIndicator,
  Column,
  DropdownMenu,
  DropdownMenuItem,
  FilterChip,
  FlowRow,
  Host,
  IconButton,
  LazyColumn,
  ListItem,
  OutlinedTextField,
  RadioButton,
  RNHostView,
  Row,
  Switch,
  Text,
  TextButton,
  useNativeState,
} from "@expo/ui/jetpack-compose";
import {
  alpha,
  background,
  clickable,
  clip,
  defaultMinSize,
  fillMaxSize,
  fillMaxWidth,
  height,
  imePadding,
  padding,
  selectable,
  semantics,
  selectableGroup,
  Shapes,
  size,
  toggleable,
  weight,
} from "@expo/ui/jetpack-compose/modifiers";
import { SymbolView, type AndroidSymbol } from "expo-symbols";
import { useCallback, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { useWindowDimensions } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { scheduleOnRN, scheduleOnUI } from "react-native-worklets";
import { color } from "../theme.js";
import { addressWords, isAddress } from "../ui/address-words.js";
import { opensteerMaterialColors } from "../ui/material-colors.js";
import { pillHeight, usePillFloats } from "../ui/pill-room.js";
import { plainSentence, type SentencePart } from "../ui/sentence-parts.js";
import type { NativeSettingsStep, NativeSettingsTone } from "./native-settings-page.types.js";
import type { SettingsActionModel } from "./settings-model.js";

/**
 * Material 3 building blocks for Settings on Android. Rows are list items in
 * plain groups under a coloured section header, as Android's own Settings
 * draws them; the one main action on a page is a filled button.
 */

const toneColor: Record<NativeSettingsTone, string> = {
  neutral: color.muted,
  good: color.green,
  attention: color.amber,
  bad: color.red,
};
const transparent = "#00000000";
const rowColors = { containerColor: transparent };
const gutter = 16;
/** Material's smallest touch target: a row or button any shorter is missed by a thumb. */
const touchTarget = 48;

/**
 * A Material Symbol inside a Compose row, in place of a Unicode character a device font may draw
 * as a box and TalkBack reads by its character name ("down-pointing small triangle"). The glyph
 * is decoration: the row or control around it says what it means.
 */
function Glyph(props: {
  readonly name: AndroidSymbol;
  readonly size: number;
  readonly tint: string;
}): ReactNode {
  return (
    <RNHostView matchContents>
      <SymbolView
        accessibilityElementsHidden
        importantForAccessibility="no-hide-descendants"
        name={{ android: props.name }}
        size={props.size}
        tintColor={props.tint}
      />
    </RNHostView>
  );
}

/** One Material theme for every Settings surface: the app's dark ground and ember accent. */
export function SettingsHost(props: { readonly children: ReactNode }): ReactNode {
  return (
    <Host colorScheme="dark" colorOverrides={opensteerMaterialColors} style={{ flex: 1 }}>
      {props.children}
    </Host>
  );
}

/** The scrolling page every Settings screen is: lazy, so long lists stay smooth. */
/** First in a page's list: a row of its own for the connection pill, while it floats there. */
export function PillRoom(): ReactNode {
  return usePillFloats() ? <Box modifiers={[fillMaxWidth(), height(pillHeight)]} /> : null;
}

export function SettingsList(props: {
  readonly children: ReactNode;
  readonly footer?: ReactNode;
}): ReactNode {
  if (!props.footer)
    return (
      <LazyColumn
        contentPadding={{ top: 8, bottom: 40 }}
        modifiers={[fillMaxWidth(), imePadding()]}
      >
        {props.children}
      </LazyColumn>
    );
  // Move the viewport and footer together so Compose can scroll the focused
  // field into the visible list when the keyboard resizes it.
  return (
    <Column modifiers={[fillMaxSize(), imePadding()]}>
      <LazyColumn contentPadding={{ top: 8, bottom: 16 }} modifiers={[fillMaxWidth(), weight(1)]}>
        {props.children}
      </LazyColumn>
      <SettingsListFooter>{props.footer}</SettingsListFooter>
    </Column>
  );
}

function SettingsListFooter(props: { readonly children: ReactNode }): ReactNode {
  const { bottom } = useSafeAreaInsets();
  return <Box modifiers={[padding(0, 0, 0, bottom)]}>{props.children}</Box>;
}

export function Section(props: {
  readonly children: ReactNode;
  readonly footer?: string | undefined;
  readonly footerTone?: "danger" | undefined;
  readonly title?: string | undefined;
}): ReactNode {
  return (
    <>
      {props.title ? <SectionHeader title={props.title} /> : <Box modifiers={[size(1, 12)]} />}
      {props.children}
      {props.footer ? <Footer text={props.footer} tone={props.footerTone} /> : null}
    </>
  );
}

export function SectionHeader(props: {
  readonly title: string;
  readonly onPress?: () => void;
  readonly expanded?: boolean;
}): ReactNode {
  return (
    <Row
      verticalAlignment="center"
      horizontalArrangement={{ spacedBy: 4 }}
      modifiers={[
        fillMaxWidth(),
        // A header that folds its section is a control: a whole row a thumb can find.
        ...(props.onPress
          ? [defaultMinSize({ minHeight: touchTarget }), clickable(props.onPress)]
          : []),
        padding(gutter, 20, gutter, 6),
        // TalkBack says the section and whether it is open, in Android's own words, not the
        // chevron's character name.
        semantics({
          contentDescription:
            props.expanded === undefined
              ? props.title
              : `${props.title}, ${props.expanded ? "expanded" : "collapsed"}`,
        }),
      ]}
    >
      <Text color={color.ember} style={{ typography: "titleSmall" }}>
        {props.title}
      </Text>
      {props.expanded === undefined ? null : (
        <Glyph name={props.expanded ? "expand_less" : "expand_more"} size={20} tint={color.muted} />
      )}
    </Row>
  );
}

export function Footer(props: {
  readonly text: string;
  readonly tone?: "danger" | undefined;
  readonly link?: { readonly label: string; readonly onPress: () => void } | null;
}): ReactNode {
  const text = (
    <Text
      color={props.tone === "danger" ? color.red : color.muted}
      modifiers={props.link ? [] : [padding(gutter, 4, gutter, 8)]}
      style={{ typography: "bodySmall" }}
    >
      {props.text}
    </Text>
  );
  if (!props.link) return text;
  const link = props.link;
  // The sentence above its link: at the largest text size it wraps, and the link stays on screen.
  return (
    <Column modifiers={[padding(gutter, 4, gutter, 8)]}>
      {text}
      <TextButton onClick={link.onPress}>
        <Text color={color.ember} style={{ typography: "labelMedium" }}>
          {link.label}
        </Text>
      </TextButton>
    </Column>
  );
}

/** A row whose content never arrived: two still bars, never a shimmer. */
export function PlaceholderRow(props: { readonly label: string }): ReactNode {
  return (
    <ListItem colors={rowColors}>
      <ListItem.HeadlineContent>
        <Column modifiers={[semantics({ contentDescription: props.label })]}>
          <Box modifiers={[size(160, 10), clip(Shapes.Circle), background(color.surfaceRaised)]} />
          <Box modifiers={[size(1, 8)]} />
          <Box modifiers={[size(96, 10), clip(Shapes.Circle), background(color.surfaceRaised)]} />
        </Column>
      </ListItem.HeadlineContent>
    </ListItem>
  );
}

/** A switch whose state never arrived: its track with no knob, never drawn as off. */
export function UnknownToggleRow(props: {
  readonly detail?: string | null | undefined;
  readonly title: string;
}): ReactNode {
  return (
    <ListItem colors={rowColors}>
      <ListItem.HeadlineContent>
        <Text color={color.text}>{props.title}</Text>
      </ListItem.HeadlineContent>
      {props.detail ? (
        <ListItem.SupportingContent>
          <Text color={color.muted}>{props.detail}</Text>
        </ListItem.SupportingContent>
      ) : null}
      <ListItem.TrailingContent>
        <Box
          modifiers={[
            semantics({ contentDescription: "Not loaded yet" }),
            size(52, 32),
            clip(Shapes.Circle),
            alpha(0.4),
            background(color.surfaceRaised),
          ]}
        />
      </ListItem.TrailingContent>
    </ListItem>
  );
}

/** A name and the line under it, optionally opening or doing something. */
/**
 * A line of a row as drawn: an email address, a host or a URL in the characters that keep it whole
 * (`address-text.tsx`); anything else as it is. Every row that holds one is a ListItem, which
 * TalkBack hears as one node, so the row says the line, plainly, and the line says nothing itself.
 */
function drawnLine(value: string, address: boolean): string {
  return address ? addressWords(value) : value;
}

export function LinkRow(props: {
  readonly expanded?: boolean | undefined;
  /** Which line is an email address, a host or a URL (`isAddress`). */
  readonly addressIn?: "title" | "detail" | undefined;
  /** The title as a sentence holding addresses among its words: each drawn as one. */
  readonly titleParts?: readonly SentencePart[] | undefined;
  readonly detail?: string | null | undefined;
  /** The detail is an ID: one line, its end cut off where it is too long. */
  readonly oneLine?: boolean | undefined;
  /** Amber for a thing that needs the person. */
  readonly detailTone?: "attention" | undefined;
  readonly destructive?: boolean | undefined;
  readonly disabled?: boolean | undefined;
  readonly lead?: ReactNode;
  /** The lead on a line of its own above the title, so the lines have the row's width. */
  readonly leadAbove?: boolean | undefined;
  readonly onPress?: (() => void) | null | undefined;
  readonly title: string;
  /** A short word on the right, such as the current choice or an action. */
  readonly trailing?: ReactNode;
  /** Read aloud in place of the title, where it alone doesn't say what the row does. */
  readonly spoken?: string | undefined;
}): ReactNode {
  const enabled = props.onPress && props.disabled !== true;
  // A ListItem is one node to TalkBack, pressable or not: Compose merges its lines, and a merged
  // node with a description is spoken as that alone. A row with an address says itself whole, as
  // written, and its lines have none of their own (the address line's would be all that is heard).
  // A button of its own in `trailing` (MenuRow's "…") is a node apart, with its own name.
  const merged =
    props.spoken !== undefined ||
    props.expanded !== undefined ||
    props.addressIn !== undefined ||
    props.titleParts !== undefined;
  const title = props.titleParts
    ? props.titleParts
        .map((part) =>
          typeof part === "string"
            ? part
            : isAddress(part.address)
              ? addressWords(part.address)
              : part.address,
        )
        .join("")
    : drawnLine(props.title, props.addressIn === "title");
  const detail = props.detail ? drawnLine(props.detail, props.addressIn === "detail") : null;
  const spoken = [
    props.spoken ?? (props.titleParts ? plainSentence(props.titleParts) : props.title),
    props.detail,
    typeof props.trailing === "string" ? props.trailing : null,
    props.expanded === undefined ? null : props.expanded ? "expanded" : "collapsed",
  ]
    .filter((line): line is string => typeof line === "string" && line !== "")
    .join(", ");
  return (
    <ListItem
      colors={rowColors}
      modifiers={[
        ...(enabled ? [clickable(props.onPress!)] : []),
        ...(merged ? [semantics({ contentDescription: spoken })] : []),
      ]}
    >
      <ListItem.HeadlineContent>
        {(() => {
          const line = (
            <Text
              color={
                props.disabled === true
                  ? color.mutedDim
                  : props.destructive === true
                    ? color.red
                    : color.text
              }
            >
              {title}
            </Text>
          );
          // Material lays a slot's children over one another: a mark above the title is a
          // Column's first child, the title its second.
          return props.leadAbove === true && props.lead ? (
            <Column verticalArrangement={{ spacedBy: 8 }}>
              {props.lead}
              {line}
            </Column>
          ) : (
            line
          );
        })()}
      </ListItem.HeadlineContent>
      {detail ? (
        <ListItem.SupportingContent>
          <Text
            color={props.detailTone === "attention" ? color.amber : color.muted}
            {...(props.oneLine ? { maxLines: 1, overflow: "ellipsis" as const } : {})}
          >
            {detail}
          </Text>
        </ListItem.SupportingContent>
      ) : null}
      {props.lead && props.leadAbove !== true ? (
        <ListItem.LeadingContent>{props.lead}</ListItem.LeadingContent>
      ) : null}
      {props.expanded !== undefined ? (
        <ListItem.TrailingContent>
          <Row horizontalArrangement={{ spacedBy: 8 }} verticalAlignment="center">
            {typeof props.trailing === "string" ? (
              <Text color={color.muted} style={{ typography: "bodyMedium" }}>
                {props.trailing}
              </Text>
            ) : null}
            <Glyph
              name={props.expanded ? "expand_less" : "expand_more"}
              size={20}
              tint={color.muted}
            />
          </Row>
        </ListItem.TrailingContent>
      ) : props.trailing === undefined || props.trailing === null ? null : (
        <ListItem.TrailingContent>
          {typeof props.trailing === "string" ? (
            <Text color={color.muted} style={{ typography: "bodyMedium" }}>
              {props.trailing}
            </Text>
          ) : (
            props.trailing
          )}
        </ListItem.TrailingContent>
      )}
    </ListItem>
  );
}

/** A plain fact: a name and its value, nothing to press. */
export function ValueRow(props: { readonly title: string; readonly value: string }): ReactNode {
  return <LinkRow title={props.title} trailing={props.value} />;
}

/** A sentence inside a group, such as why something can't be used yet. */
export function NoteRow(props: { readonly text: string }): ReactNode {
  return (
    <Text
      color={color.textSoft}
      modifiers={[padding(gutter, 8, gutter, 8)]}
      style={{ typography: "bodyMedium" }}
    >
      {props.text}
    </Text>
  );
}

/** A whole-row Material switch: the row and the switch toggle together. */
export function ToggleRow(props: {
  readonly detail?: string | null | undefined;
  readonly disabled?: boolean | undefined;
  readonly lead?: ReactNode;
  readonly onChange: (value: boolean) => void;
  readonly title: string;
  /** Read aloud in place of the title, where it alone doesn't say what it switches. */
  readonly spoken?: string | undefined;
  readonly value: boolean;
}): ReactNode {
  const enabled = props.disabled !== true;
  return (
    <ListItem
      colors={rowColors}
      modifiers={[
        toggleable(props.value, () => props.onChange(!props.value), { role: "switch", enabled }),
        ...(props.spoken === undefined
          ? []
          : [
              semantics({
                contentDescription: [props.spoken, props.detail].filter(Boolean).join(", "),
              }),
            ]),
      ]}
    >
      {props.lead ? <ListItem.LeadingContent>{props.lead}</ListItem.LeadingContent> : null}
      <ListItem.HeadlineContent>
        <Text color={enabled ? color.text : color.mutedDim}>{props.title}</Text>
      </ListItem.HeadlineContent>
      {props.detail ? (
        <ListItem.SupportingContent>
          <Text color={color.muted}>{props.detail}</Text>
        </ListItem.SupportingContent>
      ) : null}
      <ListItem.TrailingContent>
        {/* Without its own handler the switch leaves the tap to the row, as Material asks. */}
        <Switch
          enabled={enabled}
          value={props.value}
          colors={{ checkedTrackColor: color.ember, checkedThumbColor: color.inkOnEmber }}
        />
      </ListItem.TrailingContent>
    </ListItem>
  );
}

/** A thing with its switch: the row opens its other choices in place, the switch only switches. */
export function ThingToggleRow(props: {
  readonly detail?: string | undefined;
  readonly disabled?: boolean | undefined;
  readonly expanded: boolean;
  readonly lead?: ReactNode;
  readonly onChange: (value: boolean) => void;
  readonly onOpen: () => void;
  readonly title: string;
  readonly value: boolean;
}): ReactNode {
  return (
    <LinkRow
      detail={props.detail}
      lead={props.lead}
      onPress={props.onOpen}
      spoken={`${props.title}, ${props.expanded ? "expanded" : "collapsed"}`}
      title={props.title}
      trailing={
        <Row horizontalArrangement={{ spacedBy: 12 }} verticalAlignment="center">
          <Glyph
            name={props.expanded ? "expand_less" : "expand_more"}
            size={20}
            tint={color.muted}
          />
          <Switch
            colors={{ checkedTrackColor: color.ember, checkedThumbColor: color.inkOnEmber }}
            enabled={props.disabled !== true}
            modifiers={[semantics({ contentDescription: props.title })]}
            onCheckedChange={props.onChange}
            value={props.value}
          />
        </Row>
      }
    />
  );
}

/**
 * One of a few choices. Up to three fit to their labels and flow onto another
 * line if needed. More open as a menu from the row naming the current choice.
 */
export function ChoiceRow(props: {
  readonly disabled?: boolean | undefined;
  readonly choices: readonly { readonly value: string; readonly label: string }[];
  /** Always a menu from the row naming the choice. */
  readonly menu?: boolean | undefined;
  readonly onChange: (value: string) => void;
  /** The row is about this thing, which it may open, with the choice a menu beside its name. */
  readonly thing?:
    | {
        readonly detail: string | null;
        readonly lead: ReactNode;
        readonly leadAbove: boolean;
        readonly onPress?: (() => void) | undefined;
        /** The choice is the usual answer, drawn quieter so the others stand out. */
        readonly quiet: boolean;
      }
    | undefined;
  readonly title: string;
  readonly value: string;
}): ReactNode {
  const [open, setOpen] = useState(false);
  if (props.choices.length <= 3 && props.menu !== true && !props.thing)
    return (
      <Column modifiers={[padding(gutter, 8, gutter, 8)]}>
        <Text color={color.text} modifiers={[padding(0, 0, 0, 8)]}>
          {props.title}
        </Text>
        <FlowRow
          horizontalArrangement={{ spacedBy: 8 }}
          modifiers={[fillMaxWidth(), selectableGroup()]}
        >
          {props.choices.map((choice) => (
            <FilterChip
              key={choice.value}
              enabled={props.disabled !== true}
              selected={choice.value === props.value}
              onClick={() => props.onChange(choice.value)}
            >
              {choice.value === props.value ? (
                <FilterChip.LeadingIcon>
                  <Glyph name="check" size={18} tint={color.emberBright} />
                </FilterChip.LeadingIcon>
              ) : null}
              <FilterChip.Label>
                <Text style={{ typography: "labelLarge" }}>{choice.label}</Text>
              </FilterChip.Label>
            </FilterChip>
          ))}
        </FlowRow>
      </Column>
    );
  const current = props.choices.find((choice) => choice.value === props.value)?.label ?? "";
  const arrow = <Glyph name="arrow_drop_down" size={24} tint={color.muted} />;
  const menu = (trigger: ReactNode) => (
    <DropdownMenu
      expanded={open && props.disabled !== true}
      onDismissRequest={() => setOpen(false)}
    >
      <DropdownMenu.Trigger>{trigger}</DropdownMenu.Trigger>
      <DropdownMenu.Items>
        {props.choices.map((choice) => (
          <DropdownMenuItem
            key={choice.value}
            onClick={() => {
              setOpen(false);
              props.onChange(choice.value);
            }}
          >
            <DropdownMenuItem.Text>
              <Text color={choice.value === props.value ? color.ember : color.text}>
                {choice.label}
              </Text>
            </DropdownMenuItem.Text>
          </DropdownMenuItem>
        ))}
      </DropdownMenu.Items>
    </DropdownMenu>
  );
  if (props.thing)
    return (
      <LinkRow
        detail={props.thing.detail}
        lead={props.thing.lead}
        leadAbove={props.thing.leadAbove}
        onPress={props.thing.onPress}
        title={props.title}
        trailing={menu(
          <TextButton
            enabled={props.disabled !== true}
            modifiers={[semantics({ contentDescription: `${props.title}, ${current}` })]}
            onClick={() => setOpen(true)}
          >
            <Text color={props.thing.quiet ? color.muted : color.text}>{current}</Text>
            {arrow}
          </TextButton>,
        )}
      />
    );
  return menu(
    <LinkRow
      disabled={props.disabled}
      detail={current}
      onPress={() => setOpen(true)}
      title={props.title}
      trailing={arrow}
    />,
  );
}

/**
 * One choice among several, each with its own line: a radio button, or a checkbox
 * where several may be chosen. The whole row selects.
 */
export function SelectRow(props: {
  readonly detail?: string | undefined;
  readonly disabled?: boolean | undefined;
  readonly multiple?: boolean | undefined;
  readonly onPress: () => void;
  readonly selected: boolean;
  /** Read aloud in place of the title, where it alone doesn't say what it is a choice of. */
  readonly spoken?: string | undefined;
  readonly title: string;
}): ReactNode {
  const enabled = props.disabled !== true;
  return (
    <ListItem
      colors={rowColors}
      modifiers={[
        ...(enabled
          ? [
              selectable(
                props.selected,
                props.onPress,
                props.multiple === true ? "checkbox" : "radioButton",
              ),
            ]
          : []),
        ...(props.spoken === undefined
          ? []
          : [
              semantics({
                contentDescription: [props.spoken, props.detail].filter(Boolean).join(", "),
              }),
            ]),
      ]}
    >
      <ListItem.LeadingContent>
        {props.multiple === true ? (
          <Checkbox
            colors={{ checkedColor: color.ember, checkmarkColor: color.inkOnEmber }}
            enabled={enabled}
            value={props.selected}
          />
        ) : (
          <RadioButton enabled={enabled} selected={props.selected} />
        )}
      </ListItem.LeadingContent>
      <ListItem.HeadlineContent>
        <Text color={enabled ? color.text : color.mutedDim}>{props.title}</Text>
      </ListItem.HeadlineContent>
      {props.detail ? (
        <ListItem.SupportingContent>
          <Text color={color.muted}>{props.detail}</Text>
        </ListItem.SupportingContent>
      ) : null}
    </ListItem>
  );
}

/** A row with secondary actions behind Android's overflow button. */
export function MenuRow(props: {
  readonly addressIn?: "title" | "detail" | undefined;
  readonly actions: readonly {
    readonly label: string;
    readonly destructive?: boolean | undefined;
    readonly onPress: () => void;
  }[];
  readonly detail?: string | undefined;
  readonly disabled?: boolean | undefined;
  readonly destructive?: boolean | undefined;
  readonly lead?: ReactNode;
  /** The overflow button's spoken name, when the title alone isn't unique. */
  readonly menuLabel?: string | undefined;
  /** Without one, tapping the row opens its menu. */
  readonly onPress?: (() => void) | undefined;
  readonly title: string;
}): ReactNode {
  const [open, setOpen] = useState(false);
  return (
    <LinkRow
      addressIn={props.addressIn}
      detail={props.detail}
      destructive={props.destructive}
      disabled={props.disabled}
      lead={props.lead}
      onPress={props.onPress ?? (() => setOpen(true))}
      title={props.title}
      trailing={
        <DropdownMenu expanded={open} onDismissRequest={() => setOpen(false)}>
          <DropdownMenu.Trigger>
            <IconButton
              enabled={props.disabled !== true}
              onClick={() => setOpen(true)}
              modifiers={[
                semantics({
                  contentDescription: props.menuLabel ?? `More actions for ${props.title}`,
                }),
              ]}
            >
              <Glyph name="more_vert" size={24} tint={color.textSoft} />
            </IconButton>
          </DropdownMenu.Trigger>
          <DropdownMenu.Items>
            {props.actions.map((action) => (
              <DropdownMenuItem
                key={action.label}
                onClick={() => {
                  setOpen(false);
                  action.onPress();
                }}
              >
                <DropdownMenuItem.Text>
                  <Text color={action.destructive === true ? color.red : color.text}>
                    {action.label}
                  </Text>
                </DropdownMenuItem.Text>
              </DropdownMenuItem>
            ))}
          </DropdownMenu.Items>
        </DropdownMenu>
      }
    />
  );
}

/** A Settings action that is not the page's main one: a row in the accent colour. */
export function ActionRow(props: {
  readonly destructive?: boolean | undefined;
  readonly disabled?: boolean | undefined;
  readonly label: string;
  readonly onPress: () => void;
}): ReactNode {
  const enabled = props.disabled !== true;
  return (
    <ListItem colors={rowColors} modifiers={enabled ? [clickable(props.onPress)] : []}>
      <ListItem.HeadlineContent>
        <Text
          color={!enabled ? color.mutedDim : props.destructive === true ? color.red : color.ember}
          style={{ fontWeight: "500" }}
        >
          {props.label}
        </Text>
      </ListItem.HeadlineContent>
    </ListItem>
  );
}

export function ActionButton(props: {
  readonly action: SettingsActionModel | null;
  readonly onPress: () => void;
}): ReactNode {
  const action = props.action;
  return action === null ? null : (
    <ActionRow
      destructive={action.destructive}
      disabled={action.disabled}
      label={action.label}
      onPress={props.onPress}
    />
  );
}

/** The one main action on a page: a full-width filled button. */
export function PrimaryButton(props: {
  readonly disabled?: boolean | undefined;
  readonly label: string;
  readonly onPress: () => void;
}): ReactNode {
  return (
    <Box modifiers={[fillMaxWidth(), padding(gutter, 8, gutter, 8)]}>
      <Button
        enabled={props.disabled !== true}
        onClick={props.onPress}
        modifiers={[fillMaxWidth()]}
        contentPadding={{ top: 12, bottom: 12, start: 24, end: 24 }}
      >
        <Text style={{ typography: "labelLarge", fontWeight: "600" }}>{props.label}</Text>
      </Button>
    </Box>
  );
}

export function ErrorText(props: { readonly detail: string | null }): ReactNode {
  return props.detail === null ? null : (
    <Text
      color={color.red}
      modifiers={[
        padding(gutter, 4, gutter, 8),
        semantics({ contentDescription: `Error: ${props.detail}` }),
      ]}
      style={{ typography: "bodyMedium" }}
    >
      {props.detail}
    </Text>
  );
}

/**
 * A person's round initial, leading their identity row. The circle grows with the reader's text
 * size rather than the initial being held small: it is their own account's mark, beside their own
 * address, and the circle clips whatever does not fit it. 40 dp at the default size; beyond that,
 * the initial's line (titleMedium's 24 sp) and 8 dp around it.
 */
export function Avatar(props: { readonly initial: string }): ReactNode {
  const diameter = Math.max(40, Math.ceil(24 * useWindowDimensions().fontScale) + 8);
  return (
    <Box
      contentAlignment="center"
      modifiers={[size(diameter, diameter), clip(Shapes.Circle), background(color.surfaceRaised)]}
    >
      <Text color={color.textSoft} style={{ typography: "titleMedium", fontWeight: "600" }}>
        {props.initial}
      </Text>
    </Box>
  );
}

/** A coloured dot, one short state, and while something is under way its steps. */
export function StatusRow(props: {
  /** The detail is an email address, a host or a URL (`isAddress`). */
  readonly addressIn?: "label" | "detail" | undefined;
  readonly detail?: string | undefined;
  readonly label: string;
  readonly steps?: readonly NativeSettingsStep[] | undefined;
  readonly tone: NativeSettingsTone;
}): ReactNode {
  const hasSupport = props.detail !== undefined || (props.steps?.length ?? 0) > 0;
  // As LinkRow: the row, one node to TalkBack, says itself whole, steps and all.
  const spoken = [
    props.label,
    props.detail,
    ...(props.steps ?? []).map((step) => `${step.label}, ${stepWord[step.state]}`),
  ]
    .filter((line): line is string => typeof line === "string" && line !== "")
    .join(", ");
  return (
    <ListItem
      colors={rowColors}
      modifiers={props.addressIn === undefined ? [] : [semantics({ contentDescription: spoken })]}
    >
      <ListItem.LeadingContent>
        <Box modifiers={[size(10, 10), clip(Shapes.Circle), background(toneColor[props.tone])]} />
      </ListItem.LeadingContent>
      <ListItem.HeadlineContent>
        <Text color={color.text} style={{ fontWeight: "600" }}>
          {drawnLine(props.label, props.addressIn === "label")}
        </Text>
      </ListItem.HeadlineContent>
      {hasSupport ? (
        <ListItem.SupportingContent>
          <Column verticalArrangement={{ spacedBy: 8 }} modifiers={[padding(0, 4, 0, 0)]}>
            {props.detail === undefined
              ? null
              : (() => {
                  const detail = drawnLine(props.detail, props.addressIn === "detail");
                  return (
                    <Text
                      color={color.textSoft}
                      style={{
                        fontSize: 13,
                        ...(props.addressIn === "detail" ? { fontFamily: "monospace" } : {}),
                      }}
                    >
                      {detail}
                    </Text>
                  );
                })()}
            {props.steps?.map((step) => (
              <Step key={step.label} speaks={props.addressIn === undefined} step={step} />
            ))}
          </Column>
        </ListItem.SupportingContent>
      ) : null}
    </ListItem>
  );
}

/** A step's state in words: its mark is a glyph, and the row says it aloud. */
const stepWord: Record<NativeSettingsStep["state"], string> = {
  current: "under way",
  done: "done",
  failed: "failed",
  pending: "not yet",
};

const stepSymbol: Record<Exclude<NativeSettingsStep["state"], "current">, AndroidSymbol> = {
  done: "check",
  failed: "close",
  pending: "radio_button_unchecked",
};

/**
 * One step under a status. Where the row is one merged node that says itself whole (`addressIn`),
 * the step says nothing of its own: a description inside would be all that is heard.
 */
function Step({
  speaks,
  step,
}: {
  readonly speaks: boolean;
  readonly step: NativeSettingsStep;
}): ReactNode {
  return (
    <Row verticalAlignment="center" horizontalArrangement={{ spacedBy: 10 }}>
      <Box contentAlignment="center" modifiers={[size(18, 18)]}>
        {step.state === "current" ? (
          <CircularProgressIndicator
            color={color.ember}
            strokeWidth={2}
            modifiers={[size(14, 14)]}
          />
        ) : (
          <Glyph
            name={stepSymbol[step.state]}
            size={16}
            tint={
              step.state === "done"
                ? color.green
                : step.state === "failed"
                  ? color.red
                  : color.mutedDim
            }
          />
        )}
      </Box>
      {/* The mark is a glyph; the step says its state aloud with its name. */}
      <Text
        color={step.state === "pending" ? color.muted : color.text}
        modifiers={
          speaks
            ? [semantics({ contentDescription: `${step.label}, ${stepWord[step.state]}` })]
            : []
        }
        style={{ typography: "bodyMedium" }}
      >
        {step.label}
      </Text>
    </Row>
  );
}

/** A Material outlined text field that keeps the caller's value as the source of truth. */
export function InputRow(props: {
  readonly disabled?: boolean | undefined;
  /** The digits keyboard, for a value that is only a number such as a sign-in's code. */
  readonly digits?: boolean | undefined;
  readonly label: string;
  readonly maxLength?: number | undefined;
  readonly multiline?: boolean | undefined;
  readonly onChange: (value: string) => void;
  readonly secure?: boolean | undefined;
  readonly value: string;
}): ReactNode {
  const text = useNativeState(props.value);
  // Monotonic edit revision owned by the Android UI thread (main Looper):
  // - `handleValueChange` runs as a UI worklet synchronously inside Compose's `onValueChange`,
  //   bumping `revision` atomically before notifying JS via `scheduleOnRN`.
  // - Every JS write runs via `scheduleOnUI` on that same main Looper, where `ObservableState.set`
  //   is synchronous (`ExpoUIModule.kt`) and only reconciles when `revision` still matches the edit
  //   being reconciled. Because typing and reconciliation are serialized on one thread, a delayed
  //   or queued rejection can never overwrite a newer native edit or paste.
  const revision = useNativeState(0);
  const onChangeRef = useRef(props.onChange);
  onChangeRef.current = props.onChange;
  const latestEdit = useRef<{ readonly rev: number; readonly text: string } | null>(null);
  const given = useRef(props.value);
  // One commit per native edit: a caller that keeps its value (e.g. a seventh digit refused)
  // triggers no state change of its own, so the field still commits and reconciles it back.
  const [, answered] = useState(0);

  const reportEdit = useCallback((value: string, rev: number) => {
    latestEdit.current = { rev, text: value };
    onChangeRef.current(value);
    answered((count) => count + 1);
  }, []);

  const handleValueChange = useCallback(
    (value: string) => {
      "worklet";
      const nextRev = revision.get() + 1;
      revision.set(nextRev);
      scheduleOnRN(reportEdit, value, nextRev);
    },
    [reportEdit, revision],
  );

  useLayoutEffect(() => {
    const value = props.value;
    const edit = latestEdit.current;
    latestEdit.current = null;
    if (edit !== null) {
      given.current = value;
      const expectedRev = edit.rev;
      scheduleOnUI(() => {
        "worklet";
        try {
          if (revision.get() === expectedRev && text.get() !== value) {
            text.set(value);
          }
        } catch {
          // SharedObject may already be released if the row unmounted before this task ran.
        }
      });
      return;
    }
    // Between keys, any change of the caller's value is its own (a reset, a choice elsewhere),
    // even one the field showed before.
    if (given.current === value) return;
    given.current = value;
    scheduleOnUI(() => {
      "worklet";
      try {
        if (text.get() !== value) text.set(value);
      } catch {
        // SharedObject may already be released if the row unmounted before this task ran.
      }
    });
  });
  return (
    <Box modifiers={[fillMaxWidth(), padding(gutter, 4, gutter, 8)]}>
      <OutlinedTextField
        value={text}
        onValueChange={handleValueChange}
        enabled={props.disabled !== true}
        singleLine={props.multiline !== true}
        {...(props.multiline === true ? { minLines: 4, maxLines: 8 } : {})}
        {...(props.maxLength === undefined ? {} : { maxLength: props.maxLength })}
        visualTransformation={props.secure === true ? "password" : "none"}
        keyboardOptions={{
          autoCorrectEnabled: false,
          capitalization: "none",
          ...(props.secure === true ? { keyboardType: "password" as const } : {}),
          ...(props.digits === true ? { keyboardType: "number" as const } : {}),
        }}
        modifiers={[fillMaxWidth()]}
      >
        <OutlinedTextField.Label>
          <Text>{props.label}</Text>
        </OutlinedTextField.Label>
      </OutlinedTextField>
    </Box>
  );
}
