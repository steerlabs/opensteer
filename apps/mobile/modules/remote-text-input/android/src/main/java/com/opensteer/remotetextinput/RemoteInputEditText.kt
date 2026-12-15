package com.opensteer.remotetextinput

import android.content.ClipboardManager
import android.content.Context
import android.graphics.Color
import android.os.Build
import android.os.Bundle
import android.text.Selection
import android.view.ContextMenu
import android.view.DragEvent
import android.view.accessibility.AccessibilityNodeInfo
import android.view.inputmethod.HandwritingGesture
import android.view.inputmethod.PreviewableHandwritingGesture
import android.os.CancellationSignal
import java.util.concurrent.Executor
import java.util.function.IntConsumer
import android.text.InputType
import android.text.TextWatcher
import android.text.Editable
import android.util.Base64
import android.util.Log
import android.view.KeyCharacterMap
import android.view.KeyEvent
import android.view.MotionEvent
import android.view.View
import android.view.ViewConfiguration
import android.view.WindowManager
import android.widget.PopupMenu
import android.view.inputmethod.BaseInputConnection
import android.view.inputmethod.EditorInfo
import android.view.inputmethod.InputConnection
import android.view.inputmethod.InputConnectionWrapper
import android.view.inputmethod.InputMethodManager
import android.view.inputmethod.TextAttribute
import android.view.inputmethod.CompletionInfo
import android.widget.EditText
import java.io.ByteArrayOutputStream

class RemoteInputEditText(context: Context) : EditText(context) {
  private val gate = RemoteInputGate()
  private var mutating = false
  private var initialized = false
  private var editableField = false
  private var desiredFocus = false
  private var keyboardPending = false
  private var sensitive = false
  private var multiline = false
  private var composingStart = -1
  private var composingEnd = -1
  private var contextId: String? = null
  private val selection = RemoteInputSelection()
  /** A text change outside the gate: one input after it has settled, its caret part of it (CW4). */
  private val outside = RemoteInputOutsideEdit {
    gate.reserve { mapOf("type" to "input", "inputType" to "insertReplacementText", "composing" to composing(), "proxy" to snapshot()) }
  }
  private val touch = RemoteInputTouch(ViewConfiguration.getLongPressTimeout().toLong(), ViewConfiguration.get(context).scaledTouchSlop.toFloat())
  private val longPress = Runnable { if (touch.longPress(android.os.SystemClock.uptimeMillis()) != null) offerPaste() }
  var deliver: ((Map<String, Any?>) -> Unit)?
    get() = gate.deliver
    set(value) { gate.deliver = value }
  init {
    setBackgroundColor(Color.TRANSPARENT)
    setTextColor(Color.TRANSPARENT)
    setHintTextColor(Color.TRANSPARENT)
    isCursorVisible = false
    contentDescription = "Type into the remote field"
    inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_FLAG_MULTI_LINE
    gate.apply = { instruction -> applyInstruction(instruction) }
    addTextChangedListener(object : TextWatcher {
      // A text change outside the gate (a source the view does not route through it) is
      // reported as the edit it is: its own caret goes with it, never undone half.
      override fun beforeTextChanged(s: CharSequence?, start: Int, count: Int, after: Int) {
        if (initialized) outside.changing(byGate = mutating || gate.inTurn) { post(it) }
      }
      override fun onTextChanged(s: CharSequence?, start: Int, before: Int, count: Int) {}
      override fun afterTextChanged(s: Editable?) {
        outside.changed(byGate = mutating || gate.inTurn) { post(it) }
      }
    })
    onFocusChangeListener = View.OnFocusChangeListener { _, focused -> if (!focused) gate.notify(mapOf("type" to "blur")) }
    // No stylus handwriting starts on the hidden field: its gestures select and edit in place.
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) isAutoHandwritingEnabled = false
    // Autofill would set the text outside the gate.
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) importantForAutofill = View.IMPORTANT_FOR_AUTOFILL_NO_EXCLUDE_DESCENDANTS
    initialized = true
  }
  /**
   * A touch focuses the field and does nothing else: its text and cursor are invisible, so no
   * touch selects or moves anything in it (RemoteInputTouch). TextView's own touch handling never
   * sees one; a long press offers Paste.
   */
  override fun onTouchEvent(event: MotionEvent): Boolean {
    val action = when (event.actionMasked) {
      MotionEvent.ACTION_DOWN -> RemoteInputTouch.Action.DOWN
      MotionEvent.ACTION_MOVE -> RemoteInputTouch.Action.MOVE
      MotionEvent.ACTION_UP -> RemoteInputTouch.Action.UP
      MotionEvent.ACTION_CANCEL -> RemoteInputTouch.Action.CANCEL
      else -> return true
    }
    if (action == RemoteInputTouch.Action.DOWN) postDelayed(longPress, ViewConfiguration.getLongPressTimeout().toLong())
    if (action == RemoteInputTouch.Action.UP || action == RemoteInputTouch.Action.CANCEL) removeCallbacks(longPress)
    if (touch.onTouch(action, event.eventTime, event.x, event.y) == RemoteInputTouch.Outcome.FOCUS) performClick()
    return true
  }
  /** A long click (an accessibility service's, or the system's) offers Paste and selects nothing. */
  override fun performLongClick(): Boolean {
    offerPaste()
    return true
  }
  override fun performLongClick(x: Float, y: Float): Boolean = performLongClick()
  /** A secondary click or a stylus button offers Paste too; TextView's own menu moves the caret. */
  override fun performContextClick(): Boolean = performLongClick()
  override fun performContextClick(x: Float, y: Float): Boolean = performLongClick()
  override fun onCreateContextMenu(menu: ContextMenu) {}
  /** Nothing is dragged into or over the hidden field: a drag over it moves its selection. */
  override fun onDragEvent(event: DragEvent): Boolean = false
  /** Accessibility moves no caret and selects nothing in a field whose text nobody sees. */
  override fun performAccessibilityAction(action: Int, arguments: Bundle?): Boolean {
    if (action in refusedAccessibilityActions) return false
    // CW4: an accessibility set-text goes through the gate whole: its text and the caret it puts
    // at the end are one edit, sent with a beforeinput like any other.
    // CY10: only where the field is editable, as a person's typing is.
    // CZ1: anywhere else it is refused, nothing changed (never TextView's own, outside the gate).
    if (action == AccessibilityNodeInfo.ACTION_SET_TEXT) {
      if (RemoteInputSetText.of(isEditable()) == RemoteInputSetText.REFUSED) return false
      val text = arguments?.getCharSequence(AccessibilityNodeInfo.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE)?.toString() ?: ""
      change("insertReplacementText", text) { super.performAccessibilityAction(action, arguments) }
      return true
    }
    return super.performAccessibilityAction(action, arguments)
  }
  override fun onInitializeAccessibilityNodeInfo(info: AccessibilityNodeInfo) {
    super.onInitializeAccessibilityNodeInfo(info)
    for (action in refusedAccessibilityActions) info.removeAction(AccessibilityNodeInfo.AccessibilityAction(action, null))
    info.movementGranularities = 0
  }
  override fun performClick(): Boolean {
    super.performClick()
    if (!isFocused) requestFocus()
    if (desiredFocus && editableField) showKeyboard()
    return true
  }
  /** The edit menu's one use here: Paste, through the same path as Ctrl+V. */
  private fun offerPaste() {
    if (!isEditable() || !isAttachedToWindow || windowToken == null) return
    val menu = PopupMenu(context, this)
    menu.menu.add(0, android.R.id.paste, 0, android.R.string.paste)
    menu.setOnMenuItemClickListener { onTextContextMenuItem(it.itemId) }
    try {
      menu.show()
    } catch (error: WindowManager.BadTokenException) {
      Log.w(TAG, "Skipped paste menu: window token unavailable", error)
    } catch (error: IllegalStateException) {
      Log.w(TAG, "Skipped paste menu: invalid window state", error)
    } catch (error: IllegalArgumentException) {
      Log.w(TAG, "Skipped paste menu: view not attached to window manager", error)
    } catch (error: RuntimeException) {
      Log.w(TAG, "Unexpected runtime failure showing paste menu", error)
      throw error
    }
  }
  private fun isEditable() = editableField && isEnabled
  /** CZ4: an outside change still settling when the view goes gives its place in the gate back. */
  override fun onDetachedFromWindow() {
    removeCallbacks(longPress)
    outside.abandon()
    super.onDetachedFromWindow()
  }
  override fun onWindowFocusChanged(hasWindowFocus: Boolean) {
    super.onWindowFocusChanged(hasWindowFocus)
    if (initialized && hasWindowFocus) showKeyboard()
  }
  private fun showKeyboard() {
    if (keyboardPending) return
    keyboardPending = true
    post {
      keyboardPending = false
      if (hasWindowFocus() && desiredFocus && editableField && isFocused && showSoftInputOnFocus)
        (context.getSystemService(Context.INPUT_METHOD_SERVICE) as InputMethodManager).showSoftInput(this, InputMethodManager.SHOW_IMPLICIT)
    }
  }
  fun respond(instruction: Map<String, Any?>) = gate.respond(instruction)
  private fun composing(): Boolean = composingStart >= 0 && composingEnd >= composingStart
  private fun snapshot(): Map<String, Any> {
    val state = mutableMapOf<String, Any>("value" to text.toString(), "selectionStart" to minOf(selectionStart, selectionEnd).coerceAtLeast(0), "selectionEnd" to maxOf(selectionStart, selectionEnd).coerceAtLeast(0))
    if (composing()) state["markedRange"] = mapOf("start" to composingStart, "end" to composingEnd)
    return state
  }
  private fun marked(): String = if (composing()) text.toString().substring(composingStart.coerceAtMost(length()), composingEnd.coerceAtMost(length())) else ""
  private fun updateComposition() {
    composingStart = BaseInputConnection.getComposingSpanStart(text)
    composingEnd = BaseInputConnection.getComposingSpanEnd(text)
  }
  private fun applyInstruction(instruction: Map<String, Any?>) {
    if (composing()) return
    val state = instruction["set"] as? Map<*, *> ?: return
    val value = state["value"] as? String ?: return
    val start = (state["selectionStart"] as? Number)?.toInt() ?: return
    val end = (state["selectionEnd"] as? Number)?.toInt() ?: return
    if (start < 0 || end < start || end > value.length) return
    mutating = true
    setText(value)
    setSelection(start, end)
    mutating = false
  }
  fun finishComposition() {
    gate.enqueue {
      if (!composing()) return@enqueue
      val previous = marked()
      mutating = true
      BaseInputConnection.removeComposingSpans(text)
      updateComposition()
      mutating = false
      gate.notify(mapOf("type" to "compositionend", "data" to previous, "proxy" to snapshot()))
      (context.getSystemService(Context.INPUT_METHOD_SERVICE) as InputMethodManager).updateSelection(this, selectionStart, selectionEnd, -1, -1)
    }
  }
  private fun change(inputType: String, data: String?, action: () -> Unit) {
    gate.enqueue {
      gate.event(mapOf("type" to "beforeinput", "inputType" to inputType, "data" to data)) {
        val wasComposing = composing()
        val previous = marked()
        mutating = true
        action()
        updateComposition()
        mutating = false
        if (!wasComposing && composing()) gate.notify(mapOf("type" to "compositionstart", "proxy" to snapshot()))
        if (composing()) gate.notify(mapOf("type" to "compositionupdate", "data" to marked(), "proxy" to snapshot()))
        if (wasComposing && !composing()) gate.notify(mapOf("type" to "compositionend", "data" to (data ?: previous), "proxy" to snapshot()))
        gate.notify(mapOf("type" to "input", "inputType" to inputType, "composing" to composing(), "proxy" to snapshot()))
        (context.getSystemService(Context.INPUT_METHOD_SERVICE) as InputMethodManager).updateSelection(this, selectionStart, selectionEnd, composingStart, composingEnd)
      }
    }
  }
  /** The one place every selection change is seen: only the gate changes it (RemoteInputSelection). */
  override fun onSelectionChanged(start: Int, end: Int) {
    super.onSelectionChanged(start, end)
    if (!initialized) return
    // The caret an outside change moves is that change's: kept, and carried by its input. A gate
    // turn's own selection is that turn's, reported as ever (CY10).
    if (outside.ownsSelection(inTurn = gate.inTurn || mutating)) {
      selection.changed(start, end, inGateTurn = true, mutating = true)
      return
    }
    when (selection.changed(start, end, gate.inTurn, mutating)) {
      RemoteInputSelection.Outcome.REPORT -> gate.notify(mapOf("type" to "selection", "proxy" to snapshot()))
      RemoteInputSelection.Outcome.QUIET -> {}
      RemoteInputSelection.Outcome.UNDO -> {
        val (keptStart, keptEnd) = selection.restore(length())
        val wasMutating = mutating
        mutating = true
        Selection.setSelection(text, keptStart, keptEnd)
        mutating = wasMutating
      }
    }
  }
  override fun onCreateInputConnection(info: EditorInfo): InputConnection? {
    val connection = super.onCreateInputConnection(info) ?: return null
    info.imeOptions = info.imeOptions or EditorInfo.IME_FLAG_NO_EXTRACT_UI or EditorInfo.IME_FLAG_NO_PERSONALIZED_LEARNING
    return object : InputConnectionWrapper(connection, false) {
      override fun setComposingText(text: CharSequence, newCursorPosition: Int): Boolean {
        change("insertCompositionText", text.toString()) { super.setComposingText(text, newCursorPosition) }; return true
      }
      override fun setComposingText(text: CharSequence, newCursorPosition: Int, attribute: TextAttribute?): Boolean = setComposingText(text, newCursorPosition)
      override fun setComposingRegion(start: Int, end: Int, attribute: TextAttribute?): Boolean = setComposingRegion(start, end)
      override fun commitText(text: CharSequence, newCursorPosition: Int, attribute: TextAttribute?): Boolean = commitText(text, newCursorPosition)
      override fun commitCompletion(completion: CompletionInfo): Boolean {
        change("insertReplacementText", completion.text.toString()) { super.commitCompletion(completion) }; return true
      }
      override fun replaceText(start: Int, end: Int, text: CharSequence, newCursorPosition: Int, attribute: TextAttribute?): Boolean {
        val replacement = text.toString()
        change("insertReplacementText", replacement) {
          super.finishComposingText()
          super.setSelection(start, end)
          super.commitText(replacement, newCursorPosition)
        }; return true
      }
      override fun setComposingRegion(start: Int, end: Int): Boolean {
        gate.enqueue {
          val wasComposing = composing()
          mutating = true
          super.setComposingRegion(start, end)
          updateComposition()
          mutating = false
          if (!wasComposing && composing()) gate.notify(mapOf("type" to "compositionstart", "proxy" to snapshot()))
          if (composing()) gate.notify(mapOf("type" to "compositionupdate", "data" to marked(), "proxy" to snapshot()))
        }; return true
      }
      override fun finishComposingText(): Boolean {
        gate.enqueue {
          val wasComposing = composing()
          val previous = marked()
          mutating = true
          super.finishComposingText()
          updateComposition()
          mutating = false
          if (wasComposing) gate.notify(mapOf("type" to "compositionend", "data" to previous, "proxy" to snapshot()))
        }; return true
      }
      override fun commitText(text: CharSequence, newCursorPosition: Int): Boolean {
        val committed = text.toString()
        gate.enqueue {
          val intent = if (composing()) "insertFromComposition" else if (committed == "\n") "insertLineBreak" else "insertText"
          change(intent, committed) { super.commitText(committed, newCursorPosition) }
        }
        return true
      }
      override fun deleteSurroundingText(beforeLength: Int, afterLength: Int): Boolean {
        change(if (afterLength > 0 && beforeLength == 0) "deleteContentForward" else "deleteContentBackward", null) { super.deleteSurroundingText(beforeLength, afterLength) }; return true
      }
      override fun deleteSurroundingTextInCodePoints(beforeLength: Int, afterLength: Int): Boolean {
        change(if (afterLength > 0 && beforeLength == 0) "deleteContentForward" else "deleteContentBackward", null) { super.deleteSurroundingTextInCodePoints(beforeLength, afterLength) }; return true
      }
      override fun setSelection(start: Int, end: Int): Boolean {
        gate.enqueue {
          mutating = true
          super.setSelection(start, end)
          mutating = false
          gate.notify(mapOf("type" to "selection", "proxy" to snapshot()))
        }; return true
      }
      override fun performContextMenuAction(id: Int): Boolean = this@RemoteInputEditText.onTextContextMenuItem(id)
      // A stylus gesture selects or edits in place, outside the gate: refused.
      override fun performHandwritingGesture(gesture: HandwritingGesture, executor: Executor?, consumer: IntConsumer?) {
        if (executor != null && consumer != null) executor.execute { consumer.accept(InputConnection.HANDWRITING_GESTURE_RESULT_UNSUPPORTED) }
      }
      override fun previewHandwritingGesture(gesture: PreviewableHandwritingGesture, cancellationSignal: CancellationSignal?): Boolean = false
      override fun sendKeyEvent(event: KeyEvent): Boolean = this@RemoteInputEditText.dispatchKeyEvent(event)
      override fun performEditorAction(actionCode: Int): Boolean {
        dispatchKeyEvent(KeyEvent(KeyEvent.ACTION_DOWN, KeyEvent.KEYCODE_ENTER))
        dispatchKeyEvent(KeyEvent(KeyEvent.ACTION_UP, KeyEvent.KEYCODE_ENTER))
        return true
      }
    }
  }
  override fun dispatchKeyEvent(event: KeyEvent): Boolean {
    // Android owns Back/system keys, and Meta shortcuts remain available to the app.
    if (event.keyCode == KeyEvent.KEYCODE_BACK || (event.isMetaPressed && event.action != KeyEvent.ACTION_UP)) return super.dispatchKeyEvent(event)
    // CW4, CY10: a multiple key event goes through the gate, whole: its characters typed as one
    // insertion, or a key repeated as each press in turn. The event is copied before it waits:
    // the framework may recycle it once this returns.
    @Suppress("DEPRECATION")
    if (event.action == KeyEvent.ACTION_MULTIPLE) {
      when (val multiple = RemoteInputMultipleKey.of(event.keyCode == KeyEvent.KEYCODE_UNKNOWN, event.repeatCount, event.characters)) {
        is RemoteInputMultipleKey.Insert -> {
          val retained = KeyEvent(event)
          change("insertText", multiple.text) { super.dispatchKeyEvent(retained) }
        }
        is RemoteInputMultipleKey.Presses -> repeat(multiple.count) {
          for (action in listOf(KeyEvent.ACTION_DOWN, KeyEvent.ACTION_UP))
            dispatchKeyEvent(KeyEvent(event.downTime, event.eventTime, action, event.keyCode, 0, event.metaState, event.deviceId, event.scanCode, event.flags, event.source))
        }
        RemoteInputMultipleKey.Nothing -> {}
      }
      return true
    }
    if (event.action != KeyEvent.ACTION_DOWN && event.action != KeyEvent.ACTION_UP) return super.dispatchKeyEvent(event)
    val named = mapOf(KeyEvent.KEYCODE_DEL to "Backspace", KeyEvent.KEYCODE_FORWARD_DEL to "Delete", KeyEvent.KEYCODE_ENTER to "Enter", KeyEvent.KEYCODE_TAB to "Tab", KeyEvent.KEYCODE_ESCAPE to "Escape", KeyEvent.KEYCODE_PAGE_UP to "PageUp", KeyEvent.KEYCODE_PAGE_DOWN to "PageDown", KeyEvent.KEYCODE_SPACE to " ", KeyEvent.KEYCODE_MENU to "ContextMenu", KeyEvent.KEYCODE_DPAD_LEFT to "ArrowLeft", KeyEvent.KEYCODE_DPAD_RIGHT to "ArrowRight", KeyEvent.KEYCODE_DPAD_UP to "ArrowUp", KeyEvent.KEYCODE_DPAD_DOWN to "ArrowDown", KeyEvent.KEYCODE_MOVE_HOME to "Home", KeyEvent.KEYCODE_MOVE_END to "End", KeyEvent.KEYCODE_CTRL_LEFT to "Control", KeyEvent.KEYCODE_CTRL_RIGHT to "Control", KeyEvent.KEYCODE_ALT_LEFT to "Alt", KeyEvent.KEYCODE_ALT_RIGHT to "Alt", KeyEvent.KEYCODE_SHIFT_LEFT to "Shift", KeyEvent.KEYCODE_SHIFT_RIGHT to "Shift", KeyEvent.KEYCODE_META_LEFT to "Meta", KeyEvent.KEYCODE_META_RIGHT to "Meta")
    val unicode = event.getUnicodeChar(event.metaState and KeyEvent.META_CTRL_MASK.inv())
    val name = if (event.keyCode in KeyEvent.KEYCODE_F1..KeyEvent.KEYCODE_F12) "F${event.keyCode - KeyEvent.KEYCODE_F1 + 1}" else named[event.keyCode]
    val key = name ?: if (unicode > 0 && unicode and KeyCharacterMap.COMBINING_ACCENT != 0) "Dead" else if (unicode > 0) String(Character.toChars(unicode)) else "Unidentified"
    val physical = KeyEvent.keyCodeToString(event.keyCode).removePrefix("KEYCODE_")
    val code = when {
      event.keyCode in KeyEvent.KEYCODE_A..KeyEvent.KEYCODE_Z -> "Key$physical"
      event.keyCode in KeyEvent.KEYCODE_0..KeyEvent.KEYCODE_9 -> "Digit$physical"
      physical.startsWith("NUMPAD_") -> "Numpad" + (mapOf("ADD" to "Add", "SUBTRACT" to "Subtract", "MULTIPLY" to "Multiply", "DIVIDE" to "Divide", "DOT" to "Decimal", "ENTER" to "Enter", "EQUALS" to "Equal")[physical.removePrefix("NUMPAD_")] ?: physical.removePrefix("NUMPAD_"))
      physical.endsWith("_LEFT") && key in listOf("Control", "Alt", "Meta", "Shift") -> key + "Left"
      physical.endsWith("_RIGHT") && key in listOf("Control", "Alt", "Meta", "Shift") -> key + "Right"
      else -> mapOf("SPACE" to "Space", "MINUS" to "Minus", "EQUALS" to "Equal", "LEFT_BRACKET" to "BracketLeft", "RIGHT_BRACKET" to "BracketRight", "BACKSLASH" to "Backslash", "SEMICOLON" to "Semicolon", "APOSTROPHE" to "Quote", "GRAVE" to "Backquote", "COMMA" to "Comma", "PERIOD" to "Period", "SLASH" to "Slash")[physical] ?: name ?: "Unidentified"
    }
    val right = physical.endsWith("_RIGHT")
    val modifier = key in listOf("Control", "Alt", "Meta", "Shift")
    val packet = mapOf("type" to if (event.action == KeyEvent.ACTION_DOWN) "keydown" else "keyup", "key" to key, "code" to code, "alt" to event.isAltPressed, "control" to event.isCtrlPressed, "meta" to event.isMetaPressed, "shift" to event.isShiftPressed, "altGraph" to (event.metaState and KeyEvent.META_ALT_RIGHT_ON != 0 && unicode > 0), "location" to if (modifier) { if (right) 2 else 1 } else if (physical.startsWith("NUMPAD")) 3 else 0, "repeat" to (event.repeatCount > 0))
    val retained = KeyEvent(event)
    // The target owns selection; TextView must not gate clipboard intent on the local mirror.
    val clipboard = if (event.action == KeyEvent.ACTION_DOWN && event.isCtrlPressed && !event.isAltPressed && !event.isMetaPressed) {
      when (key.lowercase()) { "c" -> android.R.id.copy; "x" -> android.R.id.cut; "v" -> android.R.id.paste; else -> null }
    } else null
    gate.enqueue {
      gate.event(packet + ("composing" to composing())) {
        if (clipboard != null) onTextContextMenuItem(clipboard) else super.dispatchKeyEvent(retained)
      }
    }
    return true
  }
  /** No suggestions popup on a tap in text nobody sees; the keyboard's own autocorrect stays. */
  override fun isSuggestionsEnabled(): Boolean = false
  /**
   * The text menu's items, whichever door asks (a menu, a Ctrl or Meta shortcut, an accessibility
   * service, the input method): copy, cut, paste, undo and redo go to the page, and the keyboard
   * picker is the system's. Nothing else runs on the hidden field: Select All, start selecting,
   * replace, share, text assist and autofill would select or edit text nobody sees, outside the
   * gate. The page's own selectAll is reached through the reducer's binding instead.
   */
  override fun onTextContextMenuItem(id: Int): Boolean {
    when (id) {
      android.R.id.copy -> { gate.notify(mapOf("type" to "copy")); return true }
      android.R.id.cut -> { gate.notify(mapOf("type" to "cut")); return true }
      android.R.id.paste, android.R.id.pasteAsPlainText -> { gate.enqueue { paste() }; return true }
      // Undo and redo are the far page's own (RemoteInputUndo), through the gate.
      android.R.id.undo, android.R.id.redo -> {
        for (packet in RemoteInputUndo.chord(redo = id == android.R.id.redo)) gate.enqueue { gate.event(packet + ("composing" to composing())) }
        return true
      }
      android.R.id.switchInputMethod -> return super.onTextContextMenuItem(id)
    }
    return true
  }
  private fun paste() {
    val clip = (context.getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager).primaryClip
    val items = mutableListOf<Map<String, Any>>()
    var total = 0
    fun append(type: String, bytes: ByteArray) {
      total += bytes.size
      if (total <= 16 * 1024 * 1024 && items.size < 16) items.add(mapOf("type" to type, "data" to Base64.encodeToString(bytes, Base64.NO_WRAP)))
    }
    if (clip != null) for (i in 0 until clip.itemCount) {
      val item = clip.getItemAt(i)
      item.text?.let { append("text/plain", it.toString().toByteArray(Charsets.UTF_8)) }
      item.htmlText?.let { append("text/html", it.toByteArray(Charsets.UTF_8)) }
      item.uri?.let { uri ->
        val type = context.contentResolver.getType(uri)
        if (type?.startsWith("image/") == true) {
          try { context.contentResolver.openInputStream(uri)?.use { stream ->
            val output = ByteArrayOutputStream()
            val buffer = ByteArray(16384)
            while (output.size() <= 16 * 1024 * 1024) {
              val count = stream.read(buffer, 0, minOf(buffer.size, 16 * 1024 * 1024 + 1 - output.size()))
              if (count < 0) break
              output.write(buffer, 0, count)
            }
            append(type, output.toByteArray())
          } } catch (_: Exception) { /* The OS can revoke a provider's clipboard URI. */ }
        }
      }
    }
    gate.notify(mapOf("type" to "paste", "items" to if (total <= 16 * 1024 * 1024) items else emptyList<Map<String, Any>>()))
  }
  fun configure(context: Map<String, Any?>?, focused: Boolean, softKeyboard: Boolean = true, keyboardMayReplaceText: Boolean = true) {
    gate.enqueue {
      if (context?.get("contextId") as? String != contextId) {
        finishComposition()
        // The ending's acknowledgement precedes the reset and new-context input.
        gate.enqueue { applyConfiguration(context, focused, softKeyboard, keyboardMayReplaceText) }
      } else {
        applyConfiguration(context, focused, softKeyboard, keyboardMayReplaceText)
      }
    }
  }
  private fun applyConfiguration(context: Map<String, Any?>?, focused: Boolean, softKeyboard: Boolean, keyboardMayReplaceText: Boolean) {
    val nextContext = context?.get("contextId") as? String
    if (nextContext != contextId) {
      contextId = nextContext
      gate.contextId = nextContext
      mutating = true
      setText(""); setSelection(0)
      mutating = false
    }
    val field = context?.get("field") as? Map<*, *>
    editableField = field != null
    sensitive = field?.get("sensitive") == true
    multiline = field?.get("multiline") == true
    val mode = field?.get("inputMode") as? String
    val type = remoteInputType(field, keyboardMayReplaceText)
    if (inputType != type) { mutating = true; inputType = type; mutating = false }
    imeOptions = when (field?.get("enterKeyHint")) {
      "done" -> EditorInfo.IME_ACTION_DONE
      "go" -> EditorInfo.IME_ACTION_GO
      "next" -> EditorInfo.IME_ACTION_NEXT
      "previous" -> EditorInfo.IME_ACTION_PREVIOUS
      "search" -> EditorInfo.IME_ACTION_SEARCH
      "send" -> EditorInfo.IME_ACTION_SEND
      else -> EditorInfo.IME_ACTION_NONE
    }
    val show = focused && softKeyboard && editableField && mode != "none"
    val wasShowing = showSoftInputOnFocus && desiredFocus
    val focusChanged = desiredFocus != focused
    desiredFocus = focused
    showSoftInputOnFocus = show
    val keyboard = this.context.getSystemService(Context.INPUT_METHOD_SERVICE) as InputMethodManager
    if (wasShowing && !show) keyboard.hideSoftInputFromWindow(windowToken, 0)
    if (focused) {
      val needsFocus = !isFocused
      if (needsFocus) requestFocus()
      if (show && (needsFocus || !wasShowing)) showKeyboard()
    } else if (isFocused || focusChanged) {
      clearFocus()
    }
  }
  private companion object {
    const val TAG = "RemoteInputEditText"
    val refusedAccessibilityActions = setOf(
      AccessibilityNodeInfo.ACTION_SET_SELECTION,
      AccessibilityNodeInfo.ACTION_NEXT_AT_MOVEMENT_GRANULARITY,
      AccessibilityNodeInfo.ACTION_PREVIOUS_AT_MOVEMENT_GRANULARITY,
    )
  }
}
