import { phonePage } from "../layout/layout-navigation.js";
import { mutationIdempotencyKey, type HostClient } from "@opensteer/client/host";
import { callPluginTool } from "@opensteer/client/plugins";
import type { PhoneAction, PhoneForm, PhoneMenuItem } from "@opensteer/protocol";
import {
  createContext,
  use,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { Linking, StyleSheet, View } from "react-native";
import { space } from "../theme.js";
import type { ActionLineValue } from "../ui/action-line.js";
import { actOnce, outcomeLine } from "../ui/client-feedback.js";
import { Field, PrimaryButton, SecondaryButton } from "../ui/primitives.js";
import { Sheet } from "../ui/sheet.js";

/**
 * What a tree's controls act within: this Home, the tree's own plugin (the only one whose tools
 * a tree calls), the interface's screens, the drawer's ways to open a task or a page, and its
 * tree's read, which a tool action reads again once it has run.
 */
export interface PhoneTreeScope {
  readonly hostClient: HostClient;
  readonly pluginId: string;
  /** The interface's screens' page id, while it has screens. */
  readonly screens: string | null;
  readonly openTask: (threadId: string) => void;
  readonly openPage: (pageId: string, path: string, title: string) => void;
  readonly refresh: () => void;
}

interface TreeActions {
  /** Whether pressing `action` does anything here: a screen needs the interface to have screens. */
  readonly performs: (action: PhoneAction | undefined) => boolean;
  readonly perform: (controlId: string, action: PhoneAction, title: string) => void;
  readonly busyIds: ReadonlySet<string>;
  readonly lines: ReadonlyMap<string, ActionLineValue>;
  readonly dismiss: (controlId: string) => void;
}

const TreeActionsContext = createContext<TreeActions | null>(null);

/** How the app's own outcome lines name a tool call that never went out or lost its answer. */
const toolWords = { label: "do that", done: "done", happened: "it happened" } as const;
let serial = 0;
/** A tool's own answer, said as a line. */
const said = (text: string, tone: ActionLineValue["tone"]): ActionLineValue => ({
  haptic: tone === "danger" ? "error" : "warning",
  key: `phone-tree:${++serial}`,
  text,
  tone,
});

/**
 * Where a tree's actions run, and its one open form. It is bound to the Home and plugin it was
 * first drawn for: the drawer keys it by both, so another Home or plugin is a new one, and
 * nothing that settles after it is gone (a call's answer, a form's submit) reaches anything.
 */
export function TreeActionsHost(props: {
  readonly scope: PhoneTreeScope;
  readonly children: ReactNode;
}): ReactNode {
  const [{ hostClient, pluginId }] = useState(() => props.scope);
  // Screens, the ways to open things and the read move with the drawer; the Home and plugin don't.
  const latest = useRef(props.scope);
  latest.current = props.scope;
  const live = useRef(true);
  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
    };
  }, []);
  const [asking, setAsking] = useState<{
    readonly form: PhoneForm;
    readonly send: (answers: Readonly<Record<string, string>>) => void;
  } | null>(null);
  // Pending calls and outcome lines are keyed by stable control identity so reordering or
  // updating the tree keeps busy state, idempotency guards and errors on the right control.
  const runningRef = useRef(new Set<string>());
  const [busyIds, setBusyIds] = useState<ReadonlySet<string>>(() => new Set());
  const [lines, setLines] = useState<ReadonlyMap<string, ActionLineValue>>(() => new Map());

  const dismiss = useCallback((controlId: string) => {
    setLines((current) => {
      if (!current.has(controlId)) return current;
      const next = new Map(current);
      next.delete(controlId);
      return next;
    });
  }, []);

  // Every tool call goes through here, so a control's call runs once at a time, whatever asked.
  const call = useCallback(
    async (controlId: string, tool: string, input: Readonly<Record<string, unknown>>) => {
      if (runningRef.current.has(controlId)) return;
      runningRef.current.add(controlId);
      setBusyIds((current) => {
        const next = new Set(current);
        next.add(controlId);
        return next;
      });
      dismiss(controlId);
      let answer: { readonly line: ActionLineValue | null; readonly refresh: boolean };
      try {
        const outcome = await actOnce(hostClient, toolWords, () =>
          callPluginTool(hostClient, {
            pluginId,
            tool,
            input: input as Parameters<typeof callPluginTool>[1]["input"],
            idempotencyKey: mutationIdempotencyKey("phone-tree-tool"),
          }),
        );
        if (outcome.kind !== "confirmed")
          // A lost answer may have done it: what the tree says now is the check.
          answer = { line: outcomeLine(outcome), refresh: outcome.kind === "unconfirmed" };
        else {
          const { result } = outcome.value;
          answer =
            result.status === "completed"
              ? { line: null, refresh: true }
              : result.status === "unknown"
                ? { line: said(`It may have happened. ${result.reason}`, "muted"), refresh: true }
                : result.status === "pending"
                  ? // Needs you carries what waits on the person; the plugin's notice reads again.
                    { line: null, refresh: false }
                  : { line: said(result.reason, "danger"), refresh: false };
        }
      } finally {
        runningRef.current.delete(controlId);
        if (live.current) {
          setBusyIds((current) => {
            if (!current.has(controlId)) return current;
            const next = new Set(current);
            next.delete(controlId);
            return next;
          });
        }
      }
      if (!live.current) return;
      if (answer.line !== null) {
        const line = answer.line;
        setLines((current) => {
          const next = new Map(current);
          next.set(controlId, line);
          return next;
        });
      }
      if (answer.refresh) latest.current.refresh();
    },
    [dismiss, hostClient, pluginId],
  );

  const perform = useCallback(
    (controlId: string, action: PhoneAction, title: string) => {
      if (runningRef.current.has(controlId)) return;
      const { openPage, openTask } = latest.current;
      if ("task" in action) openTask(action.task);
      else if ("screen" in action || "page" in action) {
        const target = phonePage(action, latest.current);
        if (target) openPage(target.pluginId, target.path, title);
      } else if ("url" in action) void Linking.openURL(action.url).catch(() => undefined);
      else if (action.form === undefined) void call(controlId, action.tool, action.input ?? {});
      else {
        const { input, tool } = action;
        setAsking({
          form: action.form,
          send: (answers) => void call(controlId, tool, { ...input, ...answers }),
        });
      }
    },
    [call, pluginId],
  );

  const hasScreens = props.scope.screens !== null;
  const performs = useCallback(
    (action: PhoneAction | undefined) =>
      action !== undefined && (!("screen" in action) || hasScreens),
    [hasScreens],
  );
  const actions = useMemo(
    (): TreeActions => ({
      performs,
      perform,
      busyIds,
      lines,
      dismiss,
    }),
    [busyIds, dismiss, lines, perform, performs],
  );
  return (
    <TreeActionsContext value={actions}>
      {props.children}
      {asking === null ? null : (
        <FormSheet
          form={asking.form}
          onClose={() => setAsking(null)}
          onSubmit={(answers) => {
            setAsking(null);
            asking.send(answers);
          }}
        />
      )}
    </TreeActionsContext>
  );
}

/**
 * One control's actions: `run` performs one (a form first asks for its fields above the tree),
 * `busy` holds while its tool runs, when presses are ignored, and `line` is what the last one
 * came to when the person needs to hear it, until `dismiss`. `performs` says whether an action
 * does anything here, and `menu` is a menu's items that do, or nothing when none does.
 */
export function useTreeAction(
  controlId: string,
  items?: readonly PhoneMenuItem[],
): {
  readonly busy: boolean;
  readonly line: ActionLineValue | null;
  readonly dismiss: () => void;
  readonly performs: (action: PhoneAction | undefined) => boolean;
  readonly run: (action: PhoneAction, title: string) => void;
  readonly menu: readonly PhoneMenuItem[] | undefined;
} {
  const { busyIds, dismiss: dismissControl, lines, perform, performs } = use(TreeActionsContext)!;
  const busy = busyIds.has(controlId);
  const line = lines.get(controlId) ?? null;
  const run = useCallback(
    (action: PhoneAction, title: string) => perform(controlId, action, title),
    [controlId, perform],
  );
  const dismiss = useCallback(() => dismissControl(controlId), [controlId, dismissControl]);
  // Built once per list, so a menu keeps its items (and their ids) until the tree changes.
  const menu = useMemo(() => {
    const usable = items?.filter((item) => performs(item.onPress));
    return usable === undefined || usable.length === 0 ? undefined : usable;
  }, [items, performs]);
  return { busy, line, dismiss, performs, run, menu };
}

/** A tool action's form: its fields, as the app's own sheets ask for text, then its submit. */
function FormSheet(props: {
  readonly form: PhoneForm;
  readonly onClose: () => void;
  readonly onSubmit: (answers: Readonly<Record<string, string>>) => void;
}): ReactNode {
  const { form } = props;
  const [answers, setAnswers] = useState<Readonly<Record<string, string>>>(() =>
    Object.fromEntries(form.fields.map((field) => [field.name, field.value ?? ""])),
  );
  return (
    <Sheet
      footer={
        <View style={styles.footer}>
          <PrimaryButton label={form.submit ?? "Done"} onPress={() => props.onSubmit(answers)} />
          <SecondaryButton label="Cancel" onPress={props.onClose} />
        </View>
      }
      onClose={props.onClose}
      open
      title={form.title}
    >
      <View style={styles.body}>
        {form.fields.map((field) => (
          <Field
            input={{
              multiline: field.multiline === true,
              onChangeText: (text) => setAnswers((current) => ({ ...current, [field.name]: text })),
              ...(field.placeholder === undefined ? {} : { placeholder: field.placeholder }),
              value: answers[field.name] ?? "",
            }}
            key={field.name}
            label={field.label}
          />
        ))}
      </View>
    </Sheet>
  );
}

const styles = StyleSheet.create({
  body: { gap: space[12], padding: space[16] },
  footer: { gap: space[8] },
});
