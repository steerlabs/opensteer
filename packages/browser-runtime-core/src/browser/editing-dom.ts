/// <reference lib="dom" />

export interface EditingBeginInputRequest {
  readonly fieldId: string | null;
  readonly revision?: number | undefined;
  readonly requireCollapsed?: boolean | undefined;
}

export interface EditingPrepareRequest {
  readonly fieldId: string;
  readonly revision: number;
  readonly before: string;
  readonly after: string;
  readonly deleting: boolean;
  readonly insertion: boolean;
  readonly earlier: boolean;
}

export interface EditingPrepareResult {
  readonly ok: boolean;
  readonly composing?: boolean;
  readonly reason?: string;
  readonly replacementStart?: number;
  readonly replacementEnd?: number;
}

export interface EditingPrepareClipboardRequest {
  readonly fieldId: string | null;
  readonly requireNonSensitive: boolean;
  readonly requireCollapsed: boolean;
}

export interface EditingCopyStart {
  readonly sensitive: boolean;
  readonly text: string;
  readonly hasFocus: boolean;
  readonly isLeafFocus: boolean;
}

export interface EditingCopyEnd {
  readonly sensitive: boolean;
  readonly defaultPrevented: boolean;
  readonly hasPlainText: boolean;
  readonly text: string;
}

export interface EditingOwner {
  sensitive(): boolean;
  release(id: string): void;
  write(id: string, slot: string, value: string, expectedOrigin: string): boolean;
  passwordShown(root?: Document | ShadowRoot): boolean;
  beginInput(request?: EditingBeginInputRequest): { ok: boolean; reason?: string };
  finishInput(immediate?: boolean): void;
  beginCopy(kind: "copy" | "cut"): EditingCopyStart;
  finishCopy(): EditingCopyEnd | null;
  setRemote(enabled: boolean): void;
  publish(): void;
  prepare(request: EditingPrepareRequest): EditingPrepareResult;
  prepareClipboard(request: EditingPrepareClipboardRequest): { ok: boolean; reason?: string };
  composition(): string | null;
  armClose(fieldId: string): string | null;
  stop(): void;
}

export interface EditingObserverDomOptions {
  readonly personFill: boolean;
  readonly personSave: boolean;
  readonly initialRemote: boolean;
}

/**
 * Self-contained DOM editing / clipboard / password autofill / password-save observer.
 * Runs either compiled directly inside Electron's sandboxed isolated preload world
 * (zero eval, CSP-immune, zero CDP) or serialized via `.toString()` into a CDP isolated world.
 */
export function installEditingObserver(
  emit: (payload: string) => void,
  options: EditingObserverDomOptions,
): EditingOwner {
  const { personFill, personSave, initialRemote } = options;
  const listeners: (() => void)[] = [];
  const ids = new WeakMap<Element, string>();
  const mirrorStyleProps = [
    "direction",
    "box-sizing",
    "font-family",
    "font-size",
    "font-style",
    "font-variant",
    "font-weight",
    "font-stretch",
    "letter-spacing",
    "line-height",
    "tab-size",
    "text-align",
    "text-indent",
    "text-rendering",
    "text-transform",
    "word-spacing",
    "word-break",
    "overflow-wrap",
    "writing-mode",
    "border-top-width",
    "border-right-width",
    "border-bottom-width",
    "border-left-width",
    "padding-top",
    "padding-right",
    "padding-bottom",
    "padding-left",
  ];
  let next = 0;
  let scheduled = 0;
  let remote = initialRemote;
  let last: string | null = null;
  let anchor: unknown[] | null = null;
  let selectionRevision = 0;
  let ownInput = 0;
  let mirror: HTMLDivElement | null = null;
  let mirrorPrefix: Text | null = null;
  let mirrorSuffix: Text | null = null;
  let mirrorMarker: HTMLSpanElement | null = null;
  let mirrorStyledEl: Element | null = null;
  let mirrorStyledSize = "";
  let lastCaretEl: Element | null = null;
  let lastCaretKey = "";
  let lastCaretRect: { x: number; y: number; height: number } | null = null;
  let lastPersonKey = "";
  let observedEditContext: EventTarget | null = null;
  let stopEditContext = () => {};
  // The field composing, by its own composition events: the element and the marked text.
  let composing: { element: Element | null; text: string } | null = null;

  const on = (
    target: EventTarget,
    type: string,
    fn: EventListenerOrEventListenerObject,
    eventOptions: boolean | AddEventListenerOptions = true,
  ) => {
    target.addEventListener(type, fn, eventOptions);
    listeners.push(() => target.removeEventListener(type, fn, eventOptions));
  };

  const active = (): Element | null => {
    let element: Element | null = document.activeElement;
    while (element?.shadowRoot?.activeElement) element = element.shadowRoot.activeElement;
    return element;
  };

  const identity = (element: Element): string => {
    let id = ids.get(element);
    if (!id) {
      id = String(++next);
      ids.set(element, id);
    }
    return id;
  };

  const mechanism = (element: Element | null): "editcontext" | "control" | "rich" | null => {
    if (!element) return null;
    if ((element as { editContext?: unknown }).editContext) return "editcontext";
    if (
      element instanceof HTMLTextAreaElement ||
      (element instanceof HTMLInputElement &&
        /^(text|search|url|tel|email|password|number)$/i.test(element.type))
    )
      return "control";
    if ((element as HTMLElement).isContentEditable) return "rich";
    return null;
  };

  // CY1: a field is the same field only while it is the same element of the same kind: its
  // mechanism, its type, whether it is sensitive, whether it can be edited. An <input> reused for
  // a password after a username is another field: a new context, nothing earlier carried.
  const fieldKey = (element: Element): string => {
    const input = element as HTMLInputElement;
    return [
      identity(element),
      mechanism(element) ?? "",
      input.type ?? "",
      input.type === "password" ||
        /(?:^|\s)(?:current-password|new-password|one-time-code|cc-number|cc-csc)(?:$|\s)/.test(
          input.autocomplete ?? "",
        ),
      Boolean(input.readOnly || input.disabled),
    ].join(":");
  };

  const root = (element: Element): Element => {
    let result = element;
    while (result.parentElement?.isContentEditable) result = result.parentElement;
    return result;
  };

  const selection = (element: Element): Selection | null => {
    const scope = element.getRootNode() as
      Document | (ShadowRoot & { getSelection?: () => Selection | null });
    return scope.getSelection?.() ?? document.getSelection();
  };

  const selectionAnchor = (): unknown[] => {
    const element = active();
    const kind = mechanism(element);
    if (!kind || !element) return [element];
    if (kind === "control") {
      const control = element as HTMLInputElement | HTMLTextAreaElement;
      return [element, control.selectionStart, control.selectionEnd, control.selectionDirection];
    }
    if (kind === "editcontext") {
      const ec = (
        element as unknown as {
          editContext: { selectionStart: number; selectionEnd: number };
        }
      ).editContext;
      return [element, ec, ec.selectionStart, ec.selectionEnd];
    }
    const s = selection(element);
    return [element, s?.anchorNode, s?.anchorOffset, s?.focusNode, s?.focusOffset];
  };

  const syncSelection = () => {
    if (ownInput) return;
    const current = selectionAnchor();
    if (
      anchor &&
      (anchor.length !== current.length || anchor.some((value, index) => value !== current[index]))
    )
      selectionRevision++;
    anchor = current;
  };

  const isCollapsedSelection = (
    element: Element,
    kind: "editcontext" | "control" | "rich",
  ): boolean => {
    if (kind === "control" || kind === "editcontext") {
      const model =
        kind === "control"
          ? (element as HTMLInputElement | HTMLTextAreaElement)
          : (
              element as unknown as {
                editContext: { selectionStart: number; selectionEnd: number };
              }
            ).editContext;
      const start = model.selectionStart;
      const end = model.selectionEnd;
      return start !== null && end !== null && start === end;
    }
    const s = selection(element);
    return !!(s?.rangeCount && s.isCollapsed);
  };

  // CY3: the close's guard, armed by its re-read: the insertion that follows is cancelled at its
  // beforeinput when focus has left the field or its composition ended meanwhile.
  let closeGuard: { element: Element; ended: boolean } | null = null;

  const beginInput = (request?: EditingBeginInputRequest): { ok: boolean; reason?: string } => {
    if (request) {
      const element = active();
      const kind = mechanism(element);
      const editable = element as HTMLInputElement | null;
      if (request.fieldId === null) {
        if (document.hasFocus() && kind && editable && !editable.disabled && !editable.readOnly)
          return { ok: false, reason: "focus-changed" };
        return { ok: true };
      }
      if (
        !kind ||
        !element ||
        !editable ||
        !document.hasFocus() ||
        editable.disabled ||
        editable.readOnly ||
        fieldKey(element) !== request.fieldId
      )
        return { ok: false, reason: "focus-changed" };
      syncSelection();
      if (request.revision !== undefined && selectionRevision !== request.revision)
        return { ok: false, reason: "selection-changed" };
      if (request.requireCollapsed && !isCollapsedSelection(element, kind))
        return { ok: false, reason: "selection-not-collapsed" };
    } else {
      syncSelection();
    }
    ownInput++;
    return { ok: true };
  };

  const finishInput = (immediate = true) => {
    closeGuard = null;
    anchor = selectionAnchor();
    ownInput = Math.max(0, ownInput - 1);
    if (immediate) publish();
    else schedule();
  };

  const accept = (result: EditingPrepareResult = { ok: true }): EditingPrepareResult => {
    ownInput++;
    return result;
  };

  const rect = (range: Range): DOMRect | undefined => {
    const boxes = range.getClientRects();
    return boxes[boxes.length - 1] ?? range.getBoundingClientRect();
  };

  const caretRect = (
    element: Element,
    kind: "editcontext" | "control" | "rich",
  ): { x: number; y: number; height: number } | null => {
    if (kind === "editcontext") {
      const ec = (
        element as unknown as {
          editContext: {
            characterBounds(): DOMRect[];
            selectionEnd: number;
            characterBoundsRangeStart: number;
          };
        }
      ).editContext;
      const boxes = ec.characterBounds();
      const box = boxes[ec.selectionEnd - ec.characterBoundsRangeStart - 1];
      return box ? { x: box.right, y: box.y, height: box.height } : null;
    }
    if (kind === "rich") {
      const s = selection(element);
      if (!s?.rangeCount) return null;
      const r = s.getRangeAt(0).cloneRange();
      r.collapse(false);
      const box = rect(r);
      return box ? { x: box.x, y: box.y, height: box.height } : null;
    }
    const control = element as HTMLInputElement | HTMLTextAreaElement;
    const position = control.selectionEnd;
    if (position === null) return null;
    const style = getComputedStyle(control);
    const properties = mirrorStyleProps.map(
      (name) => [name, style.getPropertyValue(name)] as const,
    );
    const styleKey = control.tagName + "|" + properties.map(([, propValue]) => propValue).join("|");
    const box = control.getBoundingClientRect();
    const value = control.value;
    const cacheKey =
      position +
      "|" +
      control.scrollLeft +
      "|" +
      control.scrollTop +
      "|" +
      box.left +
      "|" +
      box.top +
      "|" +
      box.width +
      "|" +
      box.height +
      "|" +
      styleKey +
      "|" +
      value;
    if (lastCaretEl === control && lastCaretKey === cacheKey && lastCaretRect) return lastCaretRect;
    // Removing even an unrelated node closes Blink's native typing command.
    // Keep the measurement tree and update CharacterData without replacing nodes.
    // Update mirror nodes in place: rebuilding the hidden mirror between keystrokes splits Blink's Undo grouping.
    if (!mirror) {
      mirror = document.createElement("div");
      mirrorPrefix = document.createTextNode("");
      mirrorSuffix = document.createTextNode("");
      mirrorMarker = document.createElement("span");
      mirrorMarker.textContent = "\u200b";
      mirror.append(mirrorPrefix, mirrorMarker, mirrorSuffix);
    }
    if (mirrorStyledEl !== control || mirrorStyledSize !== styleKey) {
      // Write only the 27 text-layout properties (vs ~380 computed styles) when field/styles change.
      for (const [name, propValue] of properties) mirror.style.setProperty(name, propValue);
      Object.assign(mirror.style, {
        position: "fixed",
        visibility: "hidden",
        pointerEvents: "none",
        boxSizing: "border-box",
        margin: "0",
        whiteSpace: control.tagName === "TEXTAREA" ? "pre-wrap" : "pre",
        overflow: "hidden",
      });
      mirrorStyledEl = control;
      mirrorStyledSize = styleKey;
    }
    mirror.style.left = box.left + "px";
    mirror.style.top = box.top + "px";
    mirror.style.width = box.width + "px";
    mirror.style.height = box.height + "px";
    const prefix = value.slice(0, position);
    const suffix = value.slice(position);
    if (mirrorPrefix && mirrorPrefix.data !== prefix) mirrorPrefix.data = prefix;
    if (mirrorSuffix && mirrorSuffix.data !== suffix) mirrorSuffix.data = suffix;
    if (!mirror.isConnected) document.documentElement.append(mirror);
    mirror.scrollLeft = control.scrollLeft;
    mirror.scrollTop = control.scrollTop;
    const result = mirrorMarker?.getBoundingClientRect();
    if (mirrorPrefix?.data) mirrorPrefix.data = "";
    if (mirrorSuffix?.data) mirrorSuffix.data = "";
    lastCaretEl = control;
    lastCaretKey = cacheKey;
    lastCaretRect = result ? { x: result.x, y: result.y, height: result.height } : null;
    return lastCaretRect;
  };

  interface BoundEntry {
    document: WeakRef<Document>;
    target: WeakRef<HTMLInputElement>;
    role: "username" | "password" | "code";
    partner: WeakRef<HTMLInputElement> | null;
    group: WeakRef<HTMLInputElement>[] | undefined;
  }

  const personBindings = new Map<string, BoundEntry>();
  const inputSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
  let personBinding: string | null = null;

  const writable = (element: Element | undefined | null): element is HTMLInputElement => {
    if (
      !(element instanceof HTMLInputElement) ||
      element.ownerDocument !== document ||
      !element.isConnected ||
      element.matches(":disabled") ||
      element.readOnly ||
      element.type === "hidden"
    )
      return false;
    const style = getComputedStyle(element);
    const box = element.getBoundingClientRect();
    return (
      style.visibility === "visible" && style.display !== "none" && box.width > 0 && box.height > 0
    );
  };

  const codeGroup = (element: HTMLInputElement): HTMLInputElement[] | null => {
    if (!element.parentElement) return null;
    const children = Array.from(element.parentElement.children);
    const index = children.indexOf(element);
    const digit = (node: Element | undefined): node is HTMLInputElement =>
      writable(node) && /^(text|tel|number|password)$/.test(node.type) && node.maxLength === 1;
    if (!digit(element)) return null;
    let start = index;
    let end = index;
    while (start > 0 && digit(children[start - 1])) start--;
    while (end + 1 < children.length && digit(children[end + 1])) end++;
    return end - start + 1 >= 4 && end - start + 1 <= 8
      ? (children.slice(start, end + 1) as HTMLInputElement[])
      : null;
  };

  const loginRole = (
    element: Element | undefined | null,
  ): "username" | "password" | "code" | null => {
    if (!writable(element)) return null;
    const autocomplete = (element.autocomplete || "").toLowerCase().split(/\s+/);
    if (autocomplete.includes("new-password")) return null;
    if (
      autocomplete.includes("one-time-code") ||
      (/^(text|tel|number)$/.test(element.type) &&
        /otp|totp|2fa|mfa|one.?time|verification|security.?code|auth.?code|passcode/i.test(
          [
            element.name,
            element.id,
            element.autocomplete,
            element.getAttribute("aria-label"),
            element.placeholder,
          ].join(" "),
        )) ||
      codeGroup(element)
    )
      return "code";
    if (element.type === "password") return "password";
    if (
      autocomplete.includes("username") ||
      autocomplete.includes("email") ||
      element.type === "email" ||
      (/^(text|tel)$/.test(element.type) &&
        /user|email|login|account|identifier/i.test(element.name + " " + element.id))
    )
      return "username";
    return null;
  };

  const release = (id: string) => {
    personBindings.delete(id);
    if (personBinding === id) {
      personBinding = null;
      lastPersonKey = "";
      syncViewportObserved();
    }
  };

  const publishPerson = (activated = false) => {
    const bound = personBinding ? personBindings.get(personBinding) : undefined;
    const target = bound?.target.deref();
    if (!bound || !personBinding) return;
    if (!writable(target) || bound.document.deref() !== document) {
      release(personBinding);
      emit(JSON.stringify({ kind: "person-focus", bindingId: null }));
      return;
    }
    const box = target.getBoundingClientRect();
    const key = personBinding + "|" + box.x + "|" + box.y + "|" + box.width + "|" + box.height;
    if (!activated && key === lastPersonKey) return;
    lastPersonKey = key;
    emit(
      JSON.stringify({
        kind: "person-fill",
        bindingId: personBinding,
        role: bound.role,
        activated,
        box: { x: box.x, y: box.y, width: box.width, height: box.height },
        slots: { partner: !!bound.partner, group: !!bound.group },
      }),
    );
  };

  const activatePerson = (element: Element | undefined | null) => {
    const role = loginRole(element);
    if (!role || !(element instanceof HTMLInputElement)) return;
    if (personBinding) release(personBinding);
    const rootNode = element.getRootNode() as Document | ShadowRoot;
    const inputs = element.form
      ? Array.from(element.form.elements).filter(
          (input): input is HTMLInputElement => input instanceof HTMLInputElement,
        )
      : Array.from(rootNode.querySelectorAll("input"));
    const index = inputs.indexOf(element);
    const partner =
      role === "username"
        ? inputs.find((input) => inputs.indexOf(input) > index && loginRole(input) === "password")
        : role === "password"
          ? inputs.findLast(
              (input) => inputs.indexOf(input) < index && loginRole(input) === "username",
            )
          : null;
    const group = role === "code" ? codeGroup(element) : null;
    personBinding = crypto.randomUUID();
    personBindings.set(personBinding, {
      document: new WeakRef(document),
      target: new WeakRef(element),
      role,
      partner: partner ? new WeakRef(partner) : null,
      group: group?.map((input) => new WeakRef(input)),
    });
    publishPerson(true);
    syncViewportObserved();
  };

  const write = (id: string, slot: string, value: string, expectedOrigin: string): boolean => {
    const bound = personBindings.get(id);
    const valid = (element: HTMLInputElement | undefined): element is HTMLInputElement =>
      bound?.document.deref() === document &&
      location.origin === expectedOrigin &&
      writable(element);
    if (!bound || !valid(bound.target.deref())) return false;
    const elements =
      slot === "group"
        ? bound.group?.map((input) => input.deref())
        : slot === "target"
          ? [bound.target.deref()]
          : slot === "partner" && bound.partner
            ? [bound.partner.deref()]
            : null;
    if (
      !elements ||
      (slot === "group" && value.length !== elements.length) ||
      !elements.every(valid)
    )
      return false;
    for (let index = 0; index < elements.length; index++) {
      const element = elements[index];
      if (!element || !personBindings.has(id) || !valid(element)) return false;
      inputSetter?.call(element, slot === "group" ? value[index] : value);
      element.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
      element.dispatchEvent(new Event("change", { bubbles: true, composed: true }));
    }
    return true;
  };

  if (personFill) {
    on(document, "pointerdown", (event) => {
      if (event.isTrusted)
        activatePerson(
          event
            .composedPath()
            .find((node): node is HTMLInputElement => node instanceof HTMLInputElement),
        );
    });
    on(document, "keydown", (event) => {
      if (event.isTrusted && (event as KeyboardEvent).key === "ArrowDown") activatePerson(active());
    });
    // Focus moving among the bound fields keeps the binding: code widgets advance
    // to the next box as each digit is written.
    on(document, "focusin", () => {
      const bound = personBinding ? personBindings.get(personBinding) : undefined;
      const fields = bound ? [bound.target, bound.partner, ...(bound.group ?? [])] : [];
      if (!fields.some((field) => field?.deref() === active())) {
        if (personBinding) release(personBinding);
        emit(JSON.stringify({ kind: "person-focus", bindingId: null }));
      }
    });
  }

  // Every password field this document shows, open shadow roots included.
  const passwordShown = (searchRoot: Document | ShadowRoot = document): boolean =>
    Array.from(searchRoot.querySelectorAll('input[type="password"]')).some(writable) ||
    Array.from(searchRoot.querySelectorAll("*")).some(
      (element) => element.shadowRoot && passwordShown(element.shadowRoot),
    );

  // Held weakly, so a field the page drops takes the typed value with it.
  let saveFields = new WeakMap<
    HTMLInputElement,
    { id: string; value: string; edits: number; tainted: boolean }
  >();
  const pendingSaves = new Map<string, WeakRef<HTMLInputElement>[]>();
  let saveWatch: MutationObserver | null = null;
  let lastAttempt: string | null = null;

  if (personSave) {
    const report = (message: unknown) => emit(JSON.stringify(message));
    const eventTarget = (event: Event) => event.composedPath()[0];
    // Never offered: codes, cards and PINs, whatever the page calls the field.
    const saveExcluded = (element: HTMLInputElement) => {
      const autocomplete = (element.getAttribute("autocomplete") || "").toLowerCase().split(/\s+/);
      return (
        autocomplete.includes("one-time-code") ||
        autocomplete.some((token) => token.startsWith("cc-")) ||
        !!codeGroup(element) ||
        /otp|totp|2fa|mfa|one.?time|verification|security.?code|auth.?code|passcode|\bpin\b|pin.?code|cvv|cvc|csc|card/i.test(
          [element.name, element.id, element.getAttribute("aria-label"), element.placeholder].join(
            " ",
          ),
        )
      );
    };
    // A field counts only from a trusted edit into it while empty; a script's
    // edit taints it, and a later value the person did not type never matches.
    on(document, "beforeinput", (event) => {
      const element = eventTarget(event);
      if (!(element instanceof HTMLInputElement)) return;
      const field = saveFields.get(element);
      if (!event.isTrusted) {
        if (field) field.tainted = true;
        return;
      }
      if (!field && element.type === "password" && element.value === "" && !saveExcluded(element))
        saveFields.set(element, { id: crypto.randomUUID(), value: "", edits: 0, tainted: false });
    });
    on(document, "input", (event) => {
      const element = eventTarget(event);
      if (!(element instanceof HTMLInputElement)) return;
      const field = saveFields.get(element);
      if (!field) return;
      if (!event.isTrusted) {
        field.tainted = true;
        return;
      }
      field.value = element.value;
      field.edits++;
      report({ kind: "person-save-edit", fieldId: field.id, at: Date.now() });
    });
    const watchSaves = (roots: Iterable<Node>) => {
      saveWatch ??= new MutationObserver(() => {
        for (const [snapshotId, fields] of pendingSaves) {
          if (fields.some((field) => writable(field.deref()))) continue;
          pendingSaves.delete(snapshotId);
          report({ kind: "person-save-gone", snapshotId });
        }
        if (!pendingSaves.size) {
          saveWatch?.disconnect();
          saveWatch = null;
        }
      });
      for (const watchRoot of roots)
        saveWatch.observe(watchRoot, {
          subtree: true,
          childList: true,
          attributes: true,
          attributeFilter: ["style", "class", "hidden"],
        });
    };
    const takeSave = (node: EventTarget | undefined) => {
      if (!(node instanceof Node)) return;
      const scope =
        (node as HTMLInputElement).form ??
        (node instanceof Element ? node.closest("form") : null) ??
        node.getRootNode();
      if (!scope || !("querySelectorAll" in scope)) return;
      const inputs = Array.from((scope as ParentNode).querySelectorAll("input"));
      // One password, or a new one and its confirmation; a change of password is not offered.
      const filled = inputs.filter(
        (input) =>
          (input.type === "password" || saveFields.has(input)) &&
          writable(input) &&
          input.value !== "",
      );
      if (
        !filled.length ||
        filled.length > 2 ||
        (filled.length === 2 && filled[0]?.value !== filled[1]?.value)
      )
        return;
      if (
        !filled.every((input) => {
          const field = saveFields.get(input);
          return field && !field.tainted && field.value === input.value && !saveExcluded(input);
        })
      )
        return;
      const usable = (input: HTMLInputElement) =>
        /^(text|email|tel|hidden)$/.test(input.type) &&
        input.value !== "" &&
        !saveFields.has(input) &&
        !saveExcluded(input);
      const hinted = inputs.find(
        (input) =>
          usable(input) &&
          /(^|\s)(username|email)(\s|$)/i.test(input.getAttribute("autocomplete") || ""),
      );
      const firstFilled = filled[0]!;
      const typed = inputs
        .filter(
          (input) =>
            usable(input) &&
            input.type !== "hidden" &&
            writable(input) &&
            input.compareDocumentPosition(firstFilled) & Node.DOCUMENT_POSITION_FOLLOWING,
        )
        .pop();
      const username = (hinted ?? typed)?.value;
      const password = firstFilled.value;
      if (!username) return;
      const fieldIds = filled.map((input) => saveFields.get(input)!.id);
      // One attempt sends once, however many submit signals it raises; a new
      // edit or a corrected username is a new attempt. Nothing secret is kept.
      const attempt = JSON.stringify([
        ...filled.map((input) => {
          const f = saveFields.get(input)!;
          return [f.id, f.edits];
        }),
        username,
      ]);
      if (attempt === lastAttempt) return;
      lastAttempt = attempt;
      const snapshotId = crypto.randomUUID();
      // The document's effective origin, read before it can navigate: "null" for
      // a sandboxed frame, the creator's for about:blank and srcdoc.
      report({
        kind: "person-save",
        snapshotId,
        fieldIds,
        username,
        password,
        origin: globalThis.origin,
      });
      pendingSaves.set(
        snapshotId,
        filled.map((input) => new WeakRef(input)),
      );
      setTimeout(() => pendingSaves.delete(snapshotId), 30000);
      watchSaves(new Set<Node>([document, ...filled.map((input) => input.getRootNode())]));
    };
    on(document, "submit", (event) => takeSave(eventTarget(event)));
    on(document, "keydown", (event) => {
      if (event.isTrusted && (event as KeyboardEvent).key === "Enter") takeSave(eventTarget(event));
    });
    on(document, "click", (event) => {
      if (!event.isTrusted) return;
      const button = event
        .composedPath()
        .find(
          (node): node is Element =>
            node instanceof Element &&
            (node.closest("form")
              ? node.matches(
                  'button:not([type="button"]):not([type="reset"]), input[type="submit"], input[type="image"]',
                )
              : node.matches(
                  'button:not([type="reset"]), input[type="submit"], input[type="image"], [role="button"]',
                )),
        );
      if (button) takeSave(button);
    });
  }

  // CY4: Blink ends a composition without a compositionend when the page rewrites the field's
  // value under it (a mask): its text then is not what the composition's last input left, and
  // the field composes no more.
  let composedText: string | null = null;
  const fieldText = (element: Element | null): string | null => {
    const kind = mechanism(element);
    if (!element) return null;
    if (kind === "control") return (element as HTMLInputElement | HTMLTextAreaElement).value;
    if (kind === "editcontext")
      return (element as unknown as { editContext: { text: string } }).editContext.text;
    return element.textContent;
  };
  /** Read wherever the script asks whether the field composes: no event says it. */
  const rewritten = () => {
    if (composing && composedText !== null && fieldText(composing.element) !== composedText) {
      composing = null;
      composedText = null;
    }
  };

  let blurTimer = 0;
  let viewportObserved = false;
  let resizeObserver: ResizeObserver | null = null;

  const onViewportChange = () => {
    syncSelection();
    schedule();
  };

  const setViewportObserved = (shouldObserve: boolean) => {
    if (shouldObserve === viewportObserved) return;
    viewportObserved = shouldObserve;
    if (shouldObserve) {
      document.addEventListener("scroll", onViewportChange, { capture: true, passive: true });
      window.addEventListener("resize", onViewportChange, { capture: true, passive: true });
      const viewport = globalThis.visualViewport;
      if (viewport) {
        viewport.addEventListener("resize", schedule, { capture: true, passive: true });
        viewport.addEventListener("scroll", schedule, { capture: true, passive: true });
      }
      resizeObserver ??= new ResizeObserver(schedule);
      if (document.documentElement) resizeObserver.observe(document.documentElement);
    } else {
      document.removeEventListener("scroll", onViewportChange, true);
      window.removeEventListener("resize", onViewportChange, true);
      const viewport = globalThis.visualViewport;
      if (viewport) {
        viewport.removeEventListener("resize", schedule, true);
        viewport.removeEventListener("scroll", schedule, true);
      }
      resizeObserver?.disconnect();
    }
  };

  const hasEditableFocusNow = (element: Element | null = active()): boolean => {
    const kind = mechanism(element);
    const editable = element as HTMLInputElement | null;
    return (
      document.hasFocus() &&
      kind !== null &&
      element !== null &&
      editable !== null &&
      !editable.disabled &&
      !editable.readOnly
    );
  };

  const syncViewportObserved = (hasEditableFocus = hasEditableFocusNow()) => {
    setViewportObserved((remote && hasEditableFocus) || personBinding !== null);
  };

  const publish = () => {
    publishPerson();
    if (scheduled) cancelAnimationFrame(scheduled);
    scheduled = 0;
    if (blurTimer) clearTimeout(blurTimer);
    blurTimer = 0;
    const element = active();
    const kind = mechanism(element);
    const editable = element as HTMLInputElement | null;
    const hasEditableFocus = hasEditableFocusNow(element);
    syncViewportObserved(hasEditableFocus);
    if (!remote) return;
    syncSelection();
    if (!hasEditableFocus || !kind || !element || !editable) {
      // A button or link can receive a key without being an editing field.
      const focused =
        document.hasFocus() && element?.localName !== "iframe" && element?.localName !== "frame";
      const message = JSON.stringify({ fieldId: null, field: null, caret: null, focused });
      if (last !== message) {
        last = message;
        emit(message);
      }
      return;
    }
    const elementEditContext =
      (element as unknown as { editContext?: EventTarget | null }).editContext ?? null;
    if (observedEditContext !== elementEditContext) {
      stopEditContext();
      observedEditContext = elementEditContext;
      if (observedEditContext) {
        const context = observedEditContext as EventTarget & { text: string };
        const events = [
          "textupdate",
          "textformatupdate",
          "characterboundsupdate",
          "compositionstart",
          "compositionend",
        ];
        const track = (event: Event) => {
          if (event.type === "compositionstart") composing = { element, text: "" };
          if (event.type === "compositionend") composing = null;
          // CZ10: what an EditContext's own events left, as an input's do for the other editors.
          if (event.type === "compositionstart" || (event.type === "textupdate" && event.isTrusted))
            composedText = context.text;
          if (event.type === "compositionend") composedText = null;
          // During a composition each textupdate replaces the composition with its text.
          if (event.type === "textupdate" && composing?.element === element)
            composing.text = (event as Event & { text?: string }).text ?? "";
        };
        for (const event of events) {
          context.addEventListener(event, schedule);
          context.addEventListener(event, track);
        }
        stopEditContext = () => {
          for (const event of events) {
            context.removeEventListener(event, schedule);
            context.removeEventListener(event, track);
          }
        };
      } else stopEditContext = () => {};
    }
    const field: Record<string, unknown> = {
      kind: kind === "control" ? "text" : "rich",
      multiline: kind !== "control" || element.tagName === "TEXTAREA",
      sensitive:
        editable.type === "password" ||
        /(?:^|\s)(?:current-password|new-password|one-time-code|cc-number|cc-csc)(?:$|\s)/.test(
          editable.autocomplete ?? "",
        ),
    };
    const attrSpecs: readonly [string, string, readonly string[]][] = [
      [
        "inputmode",
        "inputMode",
        ["text", "decimal", "numeric", "tel", "search", "email", "url", "none"],
      ],
      [
        "enterkeyhint",
        "enterKeyHint",
        ["enter", "done", "go", "next", "previous", "search", "send"],
      ],
      [
        "autocapitalize",
        "autocapitalize",
        ["off", "none", "on", "sentences", "words", "characters"],
      ],
    ];
    for (const [attribute, property, allowed] of attrSpecs) {
      const value = element.getAttribute(attribute);
      if (value && allowed.includes(value)) field[property] = value;
    }
    if (!field.inputMode && element instanceof HTMLInputElement) {
      const modes: Record<string, string> = {
        email: "email",
        url: "url",
        tel: "tel",
        search: "search",
        number: "decimal",
      };
      const mapped = modes[element.type];
      if (mapped) field.inputMode = mapped;
    }
    let caret: { x: number; y: number; height: number } | null = null;
    try {
      const r = caretRect(element, kind);
      if (r && Number.isFinite(r.x) && Number.isFinite(r.y) && Number.isFinite(r.height))
        caret = { x: r.x, y: r.y, height: r.height };
    } catch {}
    const message = JSON.stringify({
      fieldId: fieldKey(element),
      selectionRevision,
      field,
      caret,
    });
    if (message !== last) {
      last = message;
      emit(message);
    }
    if (kind === "editcontext" && !scheduled) scheduled = requestAnimationFrame(publish);
  };

  const schedule = () => {
    if (!scheduled) scheduled = requestAnimationFrame(publish);
  };

  const prepare = (request: EditingPrepareRequest): EditingPrepareResult => {
    const element = active();
    const kind = mechanism(element);
    if (!kind || !element || !document.hasFocus() || fieldKey(element) !== request.fieldId)
      return { ok: false, reason: "focus-changed" };
    syncSelection();
    // An insertion goes in at the caret as it is now, whatever the page did since — except under an
    // earlier context where the live selection is non-collapsed (P3/S1).
    if (!request.insertion && selectionRevision !== request.revision)
      return { ok: false, reason: "selection-changed" };
    if (request.insertion && request.earlier && !isCollapsedSelection(element, kind))
      return { ok: false, reason: "selection-not-collapsed" };
    rewritten();
    if (composing && composing.element === element) return accept({ ok: true, composing: true });
    const before = request.before;
    const after = request.after;
    const rangeEdit = !!(before.length || after.length);
    if (kind === "control" || kind === "editcontext") {
      const control = element as HTMLInputElement | HTMLTextAreaElement;
      const ec = (
        element as unknown as {
          editContext: {
            text: string;
            selectionStart: number;
            selectionEnd: number;
            updateSelection(start: number, end: number): void;
          };
        }
      ).editContext;
      const value = kind === "control" ? control.value : ec.text;
      const start = kind === "control" ? control.selectionStart : ec.selectionStart;
      const end = kind === "control" ? control.selectionEnd : ec.selectionEnd;
      if (start === null || end === null)
        return rangeEdit ? { ok: false, reason: "range-unavailable" } : accept();
      if (
        rangeEdit &&
        (start !== end ||
          start < before.length ||
          value.slice(start - before.length, start) !== before ||
          value.slice(end, end + after.length) !== after)
      )
        return { ok: false, reason: "range-mismatch" };
      if (kind === "editcontext" && request.deleting && rangeEdit) {
        ec.updateSelection(start - before.length, end + after.length);
        return accept();
      }
      if (kind === "editcontext")
        return accept({
          ok: true,
          replacementStart: start - before.length,
          replacementEnd: end + after.length,
        });
      if (rangeEdit) control.setSelectionRange(start - before.length, end + after.length);
      return accept();
    }
    const s = selection(element);
    if (!s?.rangeCount) return { ok: false };
    const current = s.getRangeAt(0);
    const container = root(element);
    if (
      !container.contains(current.startContainer) ||
      !container.contains(current.endContainer) ||
      (rangeEdit && !s.isCollapsed)
    )
      return { ok: false };
    if (!rangeEdit) return accept();
    const prefix = document.createRange();
    prefix.selectNodeContents(container);
    prefix.setEnd(current.startContainer, current.startOffset);
    const start = prefix.toString().length;
    const text = container.textContent ?? "";
    if (
      start < before.length ||
      text.slice(start - before.length, start) !== before ||
      text.slice(start, start + after.length) !== after
    )
      return { ok: false };
    const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT);
    let node: Node | null;
    let offset = 0;
    let from: [Node, number] | null = null;
    let to: [Node, number] | null = null;
    while ((node = walker.nextNode())) {
      const end = offset + (node as Text).length;
      if (!from && start - before.length <= end) from = [node, start - before.length - offset];
      if (start + after.length <= end) {
        to = [node, start + after.length - offset];
        break;
      }
      offset = end;
    }
    if (!from || !to) return { ok: false };
    const replacement = document.createRange();
    replacement.setStart(from[0], from[1]);
    replacement.setEnd(to[0], to[1]);
    s.removeAllRanges();
    s.addRange(replacement);
    return accept();
  };

  for (const event of ["focusin", "input", "compositionupdate"])
    on(document, event, () => {
      syncSelection();
      schedule();
    });
  on(document, "selectionchange", () => {
    if (!mechanism(active()) && !personBinding) return;
    syncSelection();
    schedule();
  });
  on(document, "compositionstart", () => {
    composing = { element: active(), text: "" };
  });
  on(document, "compositionupdate", (event) => {
    if (composing) composing.text = (event as CompositionEvent).data ?? "";
  });
  on(document, "compositionend", () => {
    if (closeGuard) closeGuard.ended = true;
    composing = null;
    if (!ownInput) selectionRevision++;
    schedule();
  });
  on(document, "compositionstart", () => {
    composedText = fieldText(active());
  });
  // CZ10: the browser's own input only: a page's synthetic input event says nothing of it.
  on(document, "input", (event) => {
    if (composing && event.isTrusted) composedText = fieldText(composing.element);
  });
  on(document, "compositionend", () => {
    composedText = null;
  });
  // The close's guard (CY3) sees the first beforeinput after it was armed: the close's own.
  on(window, "beforeinput", (event) => {
    const guard = closeGuard;
    if (!guard) return;
    closeGuard = null;
    if (active() !== guard.element || guard.ended) {
      event.preventDefault();
      event.stopImmediatePropagation();
    }
  });
  on(document, "focusout", () => {
    last = null;
    // W4: during focusout activeElement is transiently document.body before focusin runs on the
    // next field; deferring to a 0ms macrotask lets SetFocusedElement finish so switching fields
    // publishes the new field directly with no transient field: null.
    if (!blurTimer) blurTimer = window.setTimeout(publish, 0);
  });
  // Target-phase only: capture-phase blur on window intercepts every element's blur while
  // activeElement is transiently document.body during a field-to-field focus switch.
  on(
    window,
    "blur",
    () => {
      last = null;
      publish();
    },
    false,
  );

  if (!document.documentElement)
    on(document, "DOMContentLoaded", () => {
      if (viewportObserved && document.documentElement)
        resizeObserver?.observe(document.documentElement);
      schedule();
    });

  const isSensitive = (element: Element | null | undefined): boolean => {
    if (!element) return false;
    const input = element as HTMLInputElement;
    return (
      input.type === "password" ||
      /(?:current-password|new-password|one-time-code|cc-number|cc-csc)/.test(
        input.autocomplete ?? "",
      )
    );
  };

  const deepActive = (rootDoc: Document = document): { doc: Document; element: Element | null } => {
    let doc = rootDoc;
    let element: Element | null = doc.activeElement;
    while (element) {
      while (element?.shadowRoot?.activeElement) element = element.shadowRoot.activeElement;
      if (element?.tagName === "IFRAME") {
        try {
          const nextDoc = (element as HTMLIFrameElement).contentDocument;
          if (nextDoc && nextDoc !== doc) {
            doc = nextDoc;
            element = doc.activeElement;
            continue;
          }
        } catch {}
      }
      break;
    }
    return { doc, element };
  };

  const sensitive = (): boolean => {
    const { doc, element } = deepActive(document);
    return doc.hasFocus() && isSensitive(element);
  };

  const readSelection = (hintElement?: Element | null): EditingCopyStart => {
    const { doc, element: focused } = deepActive(document);
    const element = hintElement ?? focused;
    const hasFocus = doc.hasFocus();
    const isLeafFocus = hasFocus && focused?.tagName !== "IFRAME";
    if (isSensitive(focused) || (hintElement && isSensitive(hintElement)))
      return { sensitive: true, text: "", hasFocus, isLeafFocus };
    const ec = (
      element as unknown as {
        editContext?: { text: string; selectionStart: number; selectionEnd: number };
      } | null
    )?.editContext;
    if (ec) {
      const start = Math.min(ec.selectionStart, ec.selectionEnd);
      const end = Math.max(ec.selectionStart, ec.selectionEnd);
      if (end > start)
        return { sensitive: false, text: ec.text.slice(start, end), hasFocus, isLeafFocus };
    }
    if (element && (element.tagName === "INPUT" || element.tagName === "TEXTAREA")) {
      const control = element as HTMLInputElement | HTMLTextAreaElement;
      const start = control.selectionStart;
      const end = control.selectionEnd;
      if (typeof start === "number" && typeof end === "number" && end > start)
        return { sensitive: false, text: control.value.slice(start, end), hasFocus, isLeafFocus };
    }
    const targetDoc = element?.ownerDocument ?? doc;
    const roots: (ShadowRoot & { getSelection?: () => Selection | null })[] = [];
    for (let node: Element | null | undefined = element; node;) {
      const rootNode = node.getRootNode?.();
      if (
        rootNode &&
        rootNode !== targetDoc &&
        rootNode instanceof ShadowRoot &&
        typeof (rootNode as ShadowRoot & { getSelection?: () => Selection | null }).getSelection ===
          "function"
      ) {
        roots.push(rootNode as ShadowRoot & { getSelection?: () => Selection | null });
        node = rootNode.host;
      } else break;
    }
    for (const rootNode of roots) {
      const s = rootNode.getSelection?.();
      const text = s ? String(s) : "";
      if (text) return { sensitive: false, text, hasFocus, isLeafFocus };
    }
    const s = targetDoc.getSelection() as
      | (Selection & {
          getComposedRanges?: (options: { shadowRoots: ShadowRoot[] }) => readonly StaticRange[];
        })
      | null;
    const text = s ? String(s) : "";
    if (text) return { sensitive: false, text, hasFocus, isLeafFocus };
    if (s && typeof s.getComposedRanges === "function" && roots.length) {
      try {
        const ranges = s.getComposedRanges({ shadowRoots: roots });
        const first = ranges[0];
        if (first && !first.collapsed) {
          const range = targetDoc.createRange();
          range.setStart(first.startContainer, first.startOffset);
          range.setEnd(first.endContainer, first.endOffset);
          const composed = range.toString();
          if (composed) return { sensitive: false, text: composed, hasFocus, isLeafFocus };
        }
      } catch {}
    }
    return { sensitive: false, text: "", hasFocus, isLeafFocus };
  };

  let stopCopy: (() => void) | null = null;
  let copyCapture: EditingCopyEnd | null = null;

  const clearCopy = () => {
    if (stopCopy) {
      stopCopy();
      stopCopy = null;
    }
  };

  const beginCopy = (kind: "copy" | "cut"): EditingCopyStart => {
    clearCopy();
    beginInput();
    const initial = readSelection();
    if (initial.sensitive) {
      copyCapture = { sensitive: true, defaultPrevented: false, hasPlainText: false, text: "" };
      return initial;
    }
    copyCapture = null;
    const { doc } = deepActive(document);
    const targets: EventTarget[] =
      doc.defaultView && doc.defaultView !== window ? [window, doc.defaultView] : [window];
    const onCopy = (event: Event) => {
      if (!event.isTrusted) return;
      const targetNode = event.target as Node | null;
      const current = deepActive(targetNode?.ownerDocument ?? document);
      if (isSensitive(current.element)) {
        copyCapture = { sensitive: true, defaultPrevented: true, hasPlainText: false, text: "" };
        return;
      }
      const data = (event as ClipboardEvent).clipboardData;
      const hasPlainText = !!(data && Array.from(data.types ?? []).includes("text/plain"));
      const text = event.defaultPrevented && hasPlainText ? data.getData("text/plain") : "";
      copyCapture = {
        sensitive: false,
        defaultPrevented: event.defaultPrevented,
        hasPlainText,
        text,
      };
    };
    for (const target of targets) target.addEventListener(kind, onCopy, false);
    stopCopy = () => {
      for (const target of targets) target.removeEventListener(kind, onCopy, false);
    };
    return initial;
  };

  const finishCopy = (): EditingCopyEnd | null => {
    clearCopy();
    const captured = copyCapture;
    copyCapture = null;
    finishInput(false);
    return captured;
  };

  on(document, "contextmenu", (event) => {
    if (!event.isTrusted) return;
    const mouse = event as MouseEvent;
    const xlinkNs = "http://www.w3.org/1999/xlink";
    const path = event.composedPath();
    const element = path.find((node): node is HTMLElement => node instanceof HTMLElement);
    const link = path.find(
      (node): node is Element =>
        node instanceof Element &&
        (node.matches("a[href],area[href]") ||
          (node.localName === "a" &&
            (node.hasAttributeNS(xlinkNs, "href") || node.hasAttribute("xlink:href")))),
    );
    let linkUrl: string | undefined;
    try {
      const href = link
        ? (link.getAttribute("href") ??
          link.getAttributeNS(xlinkNs, "href") ??
          link.getAttribute("xlink:href"))
        : null;
      if (link && href !== null) linkUrl = new URL(href, link.baseURI).href;
    } catch {}
    const selected = !isSensitive(element) ? readSelection(element) : null;
    const editableEl = element as HTMLInputElement | undefined;
    const facts = {
      kind: "menu",
      x: mouse.clientX,
      y: mouse.clientY,
      editable: !!mechanism(element ?? null) && !editableEl?.disabled && !editableEl?.readOnly,
      selection: Boolean(selected && !selected.sensitive && selected.text),
      ...(linkUrl && linkUrl.length <= 16384 ? { linkUrl } : {}),
    };
    // Chromium checkpoints microtasks between listeners; wait for the whole dispatch.
    setTimeout(() => {
      if (!event.defaultPrevented) emit(JSON.stringify(facts));
    }, 0);
  });

  const prepareClipboard = (
    request: EditingPrepareClipboardRequest,
  ): { ok: boolean; reason?: string } => {
    const element = active();
    const kind = mechanism(element);
    const editable = element as HTMLInputElement | null;
    if (request.fieldId !== null) {
      if (
        !kind ||
        !element ||
        !editable ||
        !document.hasFocus() ||
        editable.disabled ||
        editable.readOnly ||
        fieldKey(element) !== request.fieldId
      )
        return { ok: false, reason: "focus-changed" };
      if (request.requireNonSensitive && isSensitive(element))
        return { ok: false, reason: "sensitive" };
      if (request.requireCollapsed && !isCollapsedSelection(element, kind))
        return { ok: false, reason: "selection-not-collapsed" };
      syncSelection();
      ownInput++;
      return { ok: true };
    }
    if (document.hasFocus() && kind && editable && !editable.disabled && !editable.readOnly)
      return { ok: false, reason: "focus-changed" };
    if (request.requireNonSensitive && sensitive()) return { ok: false, reason: "sensitive" };
    return { ok: true };
  };

  const owner: EditingOwner = {
    sensitive,
    release,
    write,
    passwordShown,
    beginInput,
    finishInput,
    beginCopy,
    finishCopy,
    setRemote: (enabled: boolean) => {
      if (remote === enabled) return;
      remote = enabled;
      if (enabled) {
        last = null;
        lastCaretKey = "";
        schedule();
      } else if (!personBinding) {
        setViewportObserved(false);
      }
    },
    publish: () => {
      last = null;
      lastCaretKey = "";
      mirrorStyledEl = null;
      lastPersonKey = "";
      schedule();
    },
    prepare,
    prepareClipboard,
    /** The marked text of the active field's open composition, or null. */
    composition: () => {
      rewritten();
      return composing && composing.element === active() ? composing.text : null;
    },
    /** The same, read for the close's send: arms its one-shot guard (CY3). */
    armClose: (fieldId: string) => {
      const element = active();
      rewritten();
      if (!element || !composing || composing.element !== element || fieldKey(element) !== fieldId)
        return null;
      closeGuard = { element, ended: false };
      return composing.text;
    },
    stop: () => {
      clearCopy();
      personBinding = null;
      personBindings.clear();
      saveFields = new WeakMap();
      pendingSaves.clear();
      saveWatch?.disconnect();
      listeners.forEach((fn) => fn());
      setViewportObserved(false);
      stopEditContext();
      resizeObserver?.disconnect();
      cancelAnimationFrame(scheduled);
      clearTimeout(blurTimer);
      mirror?.remove();
    },
  };
  publish();
  return owner;
}
