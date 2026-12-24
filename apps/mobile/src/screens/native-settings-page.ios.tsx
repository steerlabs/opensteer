import {
  BottomSheet,
  Button,
  Capsule,
  Circle,
  ContextMenu,
  SwipeActions,
  Picker,
  DisclosureGroup,
  Host,
  HStack,
  Image,
  ProgressView,
  RNHostView,
  Section,
  SecureField,
  Spacer,
  Text,
  TextField,
  Toggle,
  useNativeState,
  List,
  NavigationStack,
  Toolbar,
  ToolbarItem,
  VStack,
} from "@expo/ui/swift-ui";
import {
  accessibilityAddTraits,
  autocorrectionDisabled,
  textInputAutocapitalization,
  accessibilityHidden,
  accessibilityHint,
  accessibilityLabel,
  buttonBorderShape,
  buttonStyle,
  contentShape,
  controlSize,
  disabled,
  fixedSize,
  font,
  foregroundStyle,
  frame,
  labelStyle,
  labelsHidden,
  listStyle,
  onSubmit,
  onTapGesture,
  searchable,
  navigationBarTitleDisplayMode,
  navigationTitle,
  opacity,
  padding,
  shapes,
  tag,
  textSelection,
  tint,
  pickerStyle,
} from "@expo/ui/swift-ui/modifiers";
import { useNavigation } from "@react-navigation/native";
import { setStringAsync } from "expo-clipboard";
import { useEffect, useRef, type ReactNode } from "react";
import { color } from "../theme.js";
import { useStackedLayout } from "../ui/stacked-layout.js";
import { addressWords } from "../ui/address-words.js";
import { RowMarkIcon } from "../ui/integration-icon.js";
import type {
  NativeSettingsPageProps,
  NativeSettingsRow,
  NativeSettingsStep,
  NativeSettingsTone,
} from "./native-settings-page.types.js";
import {
  Chevron,
  IdentityMark,
  LineFooter,
  Lines,
  linesAddress,
  markSize,
  PillRoom,
  PlaceholderRow,
  Tile,
} from "./settings-form-primitives.ios.js";

const toneColor: Record<NativeSettingsTone, string> = {
  neutral: color.muted,
  good: color.green,
  attention: color.amber,
  bad: color.red,
};
export function NativeSettingsPage(props: NativeSettingsPageProps) {
  const query = useNativeState(props.search?.value ?? "");
  const navigation = useNavigation();
  const onGone = props.sheet?.onGone;
  /** The sheet is away, swiped down maybe before it was asked to go. */
  const away = useRef(false);
  useEffect(() => {
    if (away.current) onGone?.();
  }, [onGone]);
  const content = (
    <List
      modifiers={[
        listStyle("insetGrouped"),
        ...(props.search
          ? [
              searchable(query, {
                prompt: props.search.prompt,
                onChange: props.search.onChange,
              }),
            ]
          : []),
      ]}
    >
      {props.sheet ? null : <PillRoom />}
      <NativeSettingsSections sections={props.sections} />
    </List>
  );
  return (
    // A sheet stands over the page it is drawn beside, so it takes no room from that page.
    <Host
      style={props.sheet ? { inset: 0, position: "absolute" } : { flex: 1 }}
      useViewportSizeMeasurement
    >
      {props.sheet ? (
        <BottomSheet
          isPresented={!onGone}
          onDismiss={() => {
            away.current = true;
            onGone?.();
          }}
          onIsPresentedChange={(open) => {
            if (!open) props.sheet?.onClose();
          }}
        >
          <NavigationStack>
            <Toolbar modifiers={[navigationTitle(props.sheet.title)]}>
              {content}
              <Toolbar.Content>
                <ToolbarItem placement="topBarTrailing">
                  <Button label="Close" onPress={props.sheet.onClose} />
                </ToolbarItem>
              </Toolbar.Content>
            </Toolbar>
          </NavigationStack>
        </BottomSheet>
      ) : props.search ? (
        // Search brings its own SwiftUI bar, which stands in for the stack's: that bar's root has
        // no back control of its own, so it draws the stack's, a chevron that names the page it
        // returns to.
        <NavigationStack>
          {/* In the bar, as on every other page: a large one stands where the pill floats. */}
          <Toolbar
            modifiers={[
              navigationTitle(props.search.title),
              navigationBarTitleDisplayMode("inline"),
            ]}
          >
            {content}
            <Toolbar.Content>
              <ToolbarItem placement="topBarLeading">
                <Button
                  label={props.search.returnsTo}
                  modifiers={[
                    labelStyle("iconOnly"),
                    accessibilityHint(`Returns to ${props.search.returnsTo}`),
                  ]}
                  onPress={() => navigation.goBack()}
                  systemImage="chevron.left"
                />
              </ToolbarItem>
            </Toolbar.Content>
          </Toolbar>
        </NavigationStack>
      ) : (
        content
      )}
    </Host>
  );
}
/** The sections of a page, for a form that draws its own header above them. */
export function NativeSettingsSections(props: {
  readonly sections: NativeSettingsPageProps["sections"];
}): ReactNode {
  return props.sections.map((section) => (
    <Section
      key={section.key}
      title={section.collapsed ? "" : section.title}
      {...(section.footer ? { footer: <LineFooter footer={section.footer} /> } : {})}
    >
      {section.collapsed ? (
        <DisclosureGroup label={section.title}>
          {section.rows.map((row) => (
            <Row key={row.key} row={row} />
          ))}
        </DisclosureGroup>
      ) : (
        section.rows.map((row) => <Row key={row.key} row={row} />)
      )}
    </Section>
  ));
}

function Row({ row }: { readonly row: NativeSettingsRow }) {
  // At the largest sizes a row's mark takes a line of its own (`stacked-layout.ts`).
  const stacked = useStackedLayout();
  if (row.inside)
    return (
      <HStack modifiers={[padding({ leading: markSize + 12 })]}>
        <Row row={{ ...row, inside: false }} />
      </HStack>
    );
  if (row.kind === "content")
    return <RNHostView matchContents={{ vertical: true }}>{row.content}</RNHostView>;
  if (row.kind === "chips") {
    const { thing } = row;
    const picker = (
      <Picker
        label={row.label}
        selection={row.value}
        onSelectionChange={row.onChange}
        // A few choices sit side by side; more than fit a row open as a menu.
        modifiers={[
          pickerStyle(thing || row.menu === true || row.choices.length > 3 ? "menu" : "segmented"),
          disabled(row.disabled ?? false),
          // The thing's own lines name the choice; VoiceOver still reads the label.
          ...(thing
            ? [labelsHidden(), fixedSize(), tint(thing.quiet ? color.muted : color.text)]
            : []),
        ]}
      >
        {row.choices.map((choice) => (
          <Text key={choice.value} modifiers={[tag(choice.value)]}>
            {choice.label}
          </Text>
        ))}
      </Picker>
    );
    if (!thing) return picker;
    const mark = (
      <RNHostView matchContents>
        <RowMarkIcon mark={thing.mark} size={28} />
      </RNHostView>
    );
    // A plain button takes only its own taps, where a list's usual one takes the whole row's and
    // the menu's with them. Around both, the row opens the thing too.
    const { onOpen, expanded } = thing;
    const opens = onOpen ? [contentShape(shapes.rectangle()), onTapGesture(onOpen)] : [];
    const open = !onOpen ? (
      <HStack modifiers={[frame({ maxWidth: Infinity, alignment: "leading" })]}>
        <Lines detail={thing.detail} title={row.label} />
      </HStack>
    ) : (
      <Button
        modifiers={[
          buttonStyle("plain"),
          ...(expanded === undefined
            ? []
            : [
                accessibilityLabel(
                  [row.label, thing.detail, expanded ? "expanded" : "collapsed"]
                    .filter(Boolean)
                    .join(", "),
                ),
              ]),
        ]}
        onPress={onOpen}
      >
        <HStack
          modifiers={[
            frame({ maxWidth: Infinity, alignment: "leading" }),
            contentShape(shapes.rectangle()),
          ]}
        >
          <Lines detail={thing.detail} title={row.label} />
        </HStack>
      </Button>
    );
    const more = !onOpen ? null : expanded === undefined ? (
      <Chevron />
    ) : (
      <Disclosure expanded={expanded} />
    );
    return stacked ? (
      <HStack alignment="center" modifiers={opens} spacing={12}>
        <VStack alignment="leading" spacing={8}>
          {mark}
          {open}
          {picker}
        </VStack>
        {more}
      </HStack>
    ) : (
      <HStack alignment="center" modifiers={opens} spacing={12}>
        {mark}
        {open}
        {picker}
        {more}
      </HStack>
    );
  }
  if (row.kind === "text" && row.role) return <AsideRow row={row} />;
  if (row.kind === "text")
    return row.initial === undefined && row.lead === undefined ? (
      <Lines
        detail={row.detail ?? null}
        title={row.label}
        titleParts={row.labelParts}
        {...linesAddress(row.addressIn)}
      />
    ) : (
      (() => {
        const mark =
          row.lead !== undefined ? (
            <RNHostView matchContents>{row.lead}</RNHostView>
          ) : (
            <IdentityMark circular initial={row.initial ?? null} />
          );
        const lines = (
          <Lines
            detail={row.detail ?? null}
            title={row.label}
            titleParts={row.labelParts}
            {...linesAddress(row.addressIn)}
          />
        );
        // Above the address at the largest sizes, so the address has the row's whole width.
        return stacked ? (
          <VStack alignment="leading" spacing={8}>
            {mark}
            {lines}
          </VStack>
        ) : (
          <HStack alignment="center" spacing={12}>
            {mark}
            {lines}
          </HStack>
        );
      })()
    );
  if (row.kind === "status") return <StatusRow row={row} />;
  if (row.kind === "choice") return <ChoiceRow row={row} />;
  if (row.kind === "primary")
    return (
      <Button
        modifiers={[
          buttonStyle("borderedProminent"),
          buttonBorderShape("capsule"),
          controlSize("large"),
          tint(color.ember),
          disabled(row.disabled ?? false),
        ]}
        onPress={row.onPress}
      >
        <Text
          modifiers={[
            font({ textStyle: "headline" }),
            foregroundStyle(color.inkOnEmber),
            frame({ maxWidth: Infinity }),
          ]}
        >
          {row.label}
        </Text>
      </Button>
    );
  if (row.kind === "button") {
    const lines = (
      <Lines
        detail={row.detail ?? null}
        title={row.label}
        {...linesAddress(row.addressIn)}
        {...(row.tone === "attention" ? { detailColor: color.amber } : {})}
        {...(row.oneLine ? { oneLine: true } : {})}
      />
    );
    const said =
      row.value === undefined && row.acts === undefined ? null : (
        <Text
          modifiers={[
            foregroundStyle(row.acts === undefined ? color.muted : color.ember),
            fixedSize(),
          ]}
        >
          {row.acts ?? row.value ?? ""}
        </Text>
      );
    const under = stacked && row.acts !== undefined;
    const plain =
      row.detail === undefined &&
      row.opens !== true &&
      row.expanded === undefined &&
      row.value === undefined &&
      row.acts === undefined ? (
        <Button
          label={row.label}
          role={row.destructive ? "destructive" : "default"}
          modifiers={[
            disabled(row.disabled ?? false),
            ...(row.destructive ? [] : [tint(color.ember)]),
          ]}
          onPress={row.onPress}
        />
      ) : (
        <Button
          modifiers={[
            disabled(row.disabled ?? false),
            accessibilityLabel(
              [
                row.spoken ?? row.label,
                row.detail,
                row.value,
                row.expanded === undefined ? null : row.expanded ? "expanded" : "collapsed",
              ]
                .filter(Boolean)
                .join(", "),
            ),
          ]}
          onPress={row.onPress}
        >
          <HStack alignment="center" modifiers={[contentShape(shapes.rectangle())]} spacing={12}>
            {row.symbol === undefined ? null : <Tile symbol={row.symbol} />}
            {/* Under the title at the largest sizes: beside it, "Turn on" breaks "Photos" in two. */}
            {under ? (
              <VStack alignment="leading" spacing={8}>
                {lines}
                {said}
              </VStack>
            ) : (
              lines
            )}
            <Spacer />
            {under ? null : said}
            {row.expanded === undefined ? null : <Disclosure expanded={row.expanded} />}
            {row.opens === true ? <Chevron /> : null}
          </HStack>
        </Button>
      );
    const lead = row.mark ? <RowMarkIcon mark={row.mark} size={28} /> : (row.lead ?? null);
    const button =
      lead === null ? (
        plain
      ) : (
        <HStack spacing={12}>
          <RNHostView matchContents>{lead}</RNHostView>
          {plain}
        </HStack>
      );
    if (!row.actions?.length) return button;
    const actions = row.actions.map((action) => (
      <Button
        key={action.label}
        label={action.label}
        role={action.destructive ? "destructive" : "default"}
        modifiers={[disabled(row.disabled ?? false)]}
        onPress={action.onPress}
      />
    ));
    return (
      <SwipeActions>
        <ContextMenu>
          <ContextMenu.Trigger>{button}</ContextMenu.Trigger>
          <ContextMenu.Items>{actions}</ContextMenu.Items>
        </ContextMenu>
        <SwipeActions.Actions allowsFullSwipe={false}>{actions}</SwipeActions.Actions>
      </SwipeActions>
    );
  }
  if (row.kind === "placeholder") return <PlaceholderRow label={row.label} />;
  if (row.kind === "toggle") {
    const value = row.value;
    if (value === null) return <UnknownToggleRow row={row} />;
    if (row.mark || row.more) return <ThingToggleRow row={row} value={value} />;
    const modifiers = [
      disabled(row.disabled ?? false),
      ...(row.spoken
        ? [accessibilityLabel([row.spoken, row.detail].filter(Boolean).join(", "))]
        : []),
    ];
    return row.detail === undefined ? (
      <Toggle label={row.label} isOn={value} modifiers={modifiers} onIsOnChange={row.onChange} />
    ) : (
      <Toggle isOn={value} modifiers={modifiers} onIsOnChange={row.onChange}>
        <Lines detail={row.detail} title={row.label} />
      </Toggle>
    );
  }
  return <Input row={row} />;
}

/** A heading or a note between a card's rows: small and quiet, so it never reads as one to tap. */
function AsideRow({ row }: { readonly row: Extract<NativeSettingsRow, { kind: "text" }> }) {
  const heading = row.role === "heading";
  return (
    <VStack alignment="leading" spacing={2}>
      <Text
        modifiers={[
          font({ textStyle: "footnote", weight: heading ? "semibold" : "regular" }),
          foregroundStyle(color.muted),
          ...(heading ? [accessibilityAddTraits(["isHeader"])] : []),
        ]}
      >
        {row.label}
      </Text>
      {row.detail ? (
        <Text modifiers={[font({ textStyle: "footnote" }), foregroundStyle(color.muted)]}>
          {row.detail}
        </Text>
      ) : null}
    </VStack>
  );
}

/** A thing with its switch: a tap beside the switch opens its other choices, never the switch. */
function ThingToggleRow({
  row,
  value,
}: {
  readonly row: Extract<NativeSettingsRow, { kind: "toggle" }>;
  readonly value: boolean;
}) {
  const { more } = row;
  const lines = <Lines detail={row.detail ?? null} title={row.label} />;
  const leading = frame({ maxWidth: Infinity, alignment: "leading" });
  return (
    <HStack alignment="center" spacing={12}>
      {row.mark ? (
        <RNHostView matchContents>
          <RowMarkIcon mark={row.mark} size={28} />
        </RNHostView>
      ) : null}
      {more ? (
        <Button
          modifiers={[
            buttonStyle("plain"),
            accessibilityLabel(
              [row.label, row.detail, more.expanded ? "expanded" : "collapsed"]
                .filter(Boolean)
                .join(", "),
            ),
          ]}
          onPress={more.onOpen}
        >
          <HStack modifiers={[leading, contentShape(shapes.rectangle())]} spacing={12}>
            {lines}
            <Spacer />
            <Disclosure expanded={more.expanded} />
          </HStack>
        </Button>
      ) : (
        <HStack modifiers={[leading]}>{lines}</HStack>
      )}
      <Toggle
        isOn={value}
        label={row.label}
        modifiers={[labelsHidden(), disabled(row.disabled ?? false)]}
        onIsOnChange={row.onChange}
      />
    </HStack>
  );
}

function Disclosure({ expanded }: { readonly expanded: boolean }) {
  return (
    <Image systemName={expanded ? "chevron.up" : "chevron.down"} size={14} color={color.muted} />
  );
}

/** One choice among several, each with its own line; the chosen ones carry a checkmark. */
function ChoiceRow({ row }: { readonly row: Extract<NativeSettingsRow, { kind: "choice" }> }) {
  return (
    <Button
      modifiers={[
        accessibilityLabel([row.spoken ?? row.label, row.detail].filter(Boolean).join(", ")),
        accessibilityAddTraits(row.selected ? ["isSelected"] : []),
        disabled(row.disabled ?? false),
      ]}
      onPress={row.onPress}
    >
      <HStack alignment="center" modifiers={[contentShape(shapes.rectangle())]} spacing={12}>
        <Lines detail={row.detail ?? null} title={row.label} />
        <Spacer />
        {row.selected ? (
          <Image
            color={color.ember}
            modifiers={[frame({ width: 20 })]}
            size={15}
            systemName="checkmark"
          />
        ) : null}
      </HStack>
    </Button>
  );
}

/** A switch whose state never arrived: its track with no knob, never drawn as off. */
function UnknownToggleRow({
  row,
}: {
  readonly row: Extract<NativeSettingsRow, { kind: "toggle" }>;
}) {
  return (
    <HStack
      alignment="center"
      spacing={12}
      modifiers={[accessibilityLabel(`${row.label}, not loaded yet`)]}
    >
      <Lines detail={row.detail ?? null} title={row.label} />
      <Spacer />
      <Capsule
        modifiers={[
          foregroundStyle(color.surfaceRaised),
          frame({ width: 51, height: 31 }),
          opacity(0.4),
        ]}
      />
    </HStack>
  );
}

/** A coloured dot, one short state, and while something is under way its steps. */
function StatusRow({ row }: { readonly row: Extract<NativeSettingsRow, { kind: "status" }> }) {
  return (
    <VStack alignment="leading" spacing={8}>
      <HStack alignment="center" spacing={8}>
        <Circle
          modifiers={[
            foregroundStyle(toneColor[row.tone]),
            frame({ width: 9, height: 9 }),
            accessibilityHidden(true),
          ]}
        />
        <Text modifiers={[font({ textStyle: "body", weight: "semibold" })]}>{row.label}</Text>
      </HStack>
      {row.detail === undefined ? null : row.addressIn === "detail" ? (
        // An address is drawn with characters that are not the address, so it is never selected:
        // Copy in the system's menu gives the address exactly.
        <ContextMenu>
          <ContextMenu.Trigger>
            <Text
              modifiers={[
                font({ textStyle: "footnote", design: "monospaced" }),
                foregroundStyle(color.textSoft),
                accessibilityLabel(row.detail),
              ]}
            >
              {addressWords(row.detail)}
            </Text>
          </ContextMenu.Trigger>
          <ContextMenu.Items>
            <Button
              label="Copy"
              onPress={() => {
                if (row.detail !== undefined) void setStringAsync(row.detail);
              }}
              systemImage="doc.on.doc"
            />
          </ContextMenu.Items>
        </ContextMenu>
      ) : (
        <Text
          modifiers={[
            font({ textStyle: "footnote" }),
            foregroundStyle(color.textSoft),
            textSelection(true),
          ]}
        >
          {row.detail}
        </Text>
      )}
      {row.steps?.map((step) => (
        <Step key={step.label} step={step} />
      ))}
    </VStack>
  );
}

function Step({ step }: { readonly step: NativeSettingsStep }): ReactNode {
  const mark =
    step.state === "current" ? (
      <ProgressView modifiers={[controlSize("small"), frame({ width: 18, height: 18 })]} />
    ) : (
      <Image
        color={
          step.state === "done" ? color.green : step.state === "failed" ? color.red : color.mutedDim
        }
        modifiers={[accessibilityHidden(true), frame({ width: 18, height: 18 })]}
        size={15}
        systemName={
          step.state === "done"
            ? "checkmark.circle.fill"
            : step.state === "failed"
              ? "xmark.circle.fill"
              : "circle"
        }
      />
    );
  return (
    <HStack alignment="center" spacing={10}>
      {mark}
      <Text
        modifiers={[
          font({ textStyle: "subheadline" }),
          foregroundStyle(step.state === "pending" ? color.muted : color.text),
        ]}
      >
        {step.label}
      </Text>
    </HStack>
  );
}

function Input({ row }: { readonly row: Extract<NativeSettingsRow, { kind: "input" }> }) {
  const text = useNativeState(row.value);
  useEffect(() => {
    text.set(row.value);
  }, [text, row.value]);
  return row.secure ? (
    <SecureField text={text} placeholder={row.label} onTextChange={row.onChange} />
  ) : (
    <TextField
      text={text}
      placeholder={row.label}
      onTextChange={row.onChange}
      modifiers={[
        accessibilityLabel(row.label),
        ...(row.verbatim ? [autocorrectionDisabled(), textInputAutocapitalization("never")] : []),
        ...(row.onSubmit ? [onSubmit(row.onSubmit)] : []),
      ]}
    />
  );
}
