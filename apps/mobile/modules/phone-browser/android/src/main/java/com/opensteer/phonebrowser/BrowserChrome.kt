package com.opensteer.phonebrowser

import android.app.Activity
import android.app.AlertDialog
import android.content.ActivityNotFoundException
import android.content.Intent
import android.graphics.Bitmap
import android.net.Uri
import android.os.Message
import android.os.SystemClock
import android.webkit.ConsoleMessage
import android.webkit.GeolocationPermissions
import android.webkit.JsPromptResult
import android.webkit.JsResult
import android.webkit.PermissionRequest
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebView
import java.util.UUID

internal class BrowserChrome(
  private val pool: PhoneBrowserPool,
  private val activity: () -> Activity?,
  private val files: SessionFiles,
  private val emit: (Map<String, Any?>) -> Unit,
  private val popup: (NativeTab, Message, Boolean) -> Boolean
) {
  private data class Dialog(val id: String, val tab: NativeTab, val page: PageDialog, var completion: (Boolean, String?) -> Unit, var default: String? = null, var pipe: String? = null)
  private data class Chooser(val id: String, val tab: NativeTab, val page: PageChooser, val callback: ValueCallback<Array<Uri>>, val params: WebChromeClient.FileChooserParams)
  private val dialogs = mutableMapOf<String, Dialog>()
  private val choosers = mutableMapOf<String, Chooser>()
  private var picker: Chooser? = null
  private var leaving: Pair<NativeTab, AlertDialog>? = null
  val pickerActive get() = picker != null
  companion object {
    const val PICKER_CODE = 53179
  }

  fun install(tab: NativeTab, browser: WebView) {
    browser.webChromeClient = object : WebChromeClient() {
      override fun onReceivedTitle(view: WebView, title: String?) {
        if (view !== tab.view) return
        val next = if (view.url == tab.bootstrap) "" else (title ?: "").take(10000)
        if (next == tab.title) return
        tab.title = next
        if (tab.history != null) pool.updateHistory(tab)
        pool.changed(tab)
      }
      override fun onProgressChanged(view: WebView, progress: Int) {
        if (view !== tab.view) return
        val starts = progress < tab.latestRawProgress
        tab.latestRawProgress = progress
        if (tab.failed) return
        // WebView names where a tab goes only while the page that opened it has written nothing into it.
        if (tab.opening) view.url?.takeIf(::isWeb)?.let { pool.beginNavigation(tab, it) }
        // Where a tapped link, a form or a page's own reload leads, it says only once that server answers.
        if (starts && !tab.loading) pool.departs(tab)
        if (progress == 100 && tab.departing) return pool.settleCancelledNavigation(tab)
        if (!tab.loading) return
        when (val decision = tab.progressCoalescer.evaluate(progress, SystemClock.uptimeMillis())) {
          is ProgressCoalescer.Decision.Drop -> return
          is ProgressCoalescer.Decision.Emit -> {
            tab.progressRunnable?.let(pool.main::removeCallbacks)
            tab.progressRunnable = null
            tab.progress = decision.value
            pool.changed(tab)
          }
          is ProgressCoalescer.Decision.Delayed -> {
            if (tab.progressRunnable != null) return
            val flush = Runnable {
              tab.progressRunnable = null
              if (tab.view !== view || !tab.loading || tab.failed) return@Runnable
              val next = tab.progressCoalescer.flush(tab.latestRawProgress, SystemClock.uptimeMillis()) ?: return@Runnable
              tab.progress = next
              pool.changed(tab)
            }
            tab.progressRunnable = flush
            pool.main.postDelayed(flush, decision.delayMs)
          }
        }
      }
      override fun onConsoleMessage(message: ConsoleMessage): Boolean = tab.view === browser && tab.hears?.invoke(message.message()) == true
      override fun onPermissionRequest(request: PermissionRequest) = request.deny()
      override fun onGeolocationPermissionsShowPrompt(origin: String, callback: GeolocationPermissions.Callback) = callback.invoke(origin, false, false)
      override fun onJsAlert(view: WebView, url: String, message: String, result: JsResult) = dialog(tab, view, "alert", message, result)
      override fun onJsConfirm(view: WebView, url: String, message: String, result: JsResult) = dialog(tab, view, "confirm", message, result)
      override fun onJsPrompt(view: WebView, url: String, message: String, defaultValue: String, result: JsPromptResult) = dialog(tab, view, "prompt", message, result, defaultValue)
      override fun onJsBeforeUnload(view: WebView, url: String, message: String, result: JsResult) = dialog(tab, view, "beforeunload", message, result)
      override fun onCreateWindow(view: WebView, isDialog: Boolean, isUserGesture: Boolean, resultMsg: Message): Boolean = view === tab.view && popup(tab, resultMsg, isUserGesture)
      override fun onCloseWindow(window: WebView) {
        if (window === tab.view) tab.pageClose.close(pool.ref(tab), { pool.destroyNow(tab.id) }, emit)
      }
      override fun onShowFileChooser(view: WebView, callback: ValueCallback<Array<Uri>>, params: FileChooserParams): Boolean {
        if (view !== tab.view) { callback.onReceiveValue(null); return true }
        cancelChooser(tab)
        val document = tab.documentId
        if (document == null || !tab.document.isDone) { callback.onReceiveValue(null); return true }
        val person = pool.isForeground && tab.hostId != null && tab.interactive &&
          tab.interactionOrigin.isPersonOwned(mountedInteractive = true, nowMs = SystemClock.uptimeMillis())
        val chooser = Chooser(UUID.randomUUID().toString(), tab, PageChooser(pool.gate.epoch, tab.generation, document, person), callback, params)
        choosers[tab.id] = chooser
        emit(pool.documentRef(tab) + mapOf("type" to "upload", "chooserId" to chooser.id, "accept" to params.acceptTypes.toList(), "multiple" to (params.mode == FileChooserParams.MODE_OPEN_MULTIPLE)))
        if (person) {
          try {
            if (picker != null) throw BrowserFailure("picker-busy")
            picker = chooser
            val intent = Intent(Intent.ACTION_OPEN_DOCUMENT).addCategory(Intent.CATEGORY_OPENABLE).setType("*/*")
              .putExtra(Intent.EXTRA_ALLOW_MULTIPLE, params.mode == FileChooserParams.MODE_OPEN_MULTIPLE)
            val accept = params.acceptTypes.filter { it.contains('/') && !it.contains(';') }
            if (accept.isNotEmpty()) intent.putExtra(Intent.EXTRA_MIME_TYPES, accept.toTypedArray())
            (activity() ?: throw BrowserFailure("foreground-required")).startActivityForResult(intent, PICKER_CODE)
          } catch (_: Exception) { cancelChooser(tab) }
        }
        return true
      }
    }
  }

  private fun dialog(tab: NativeTab, view: WebView, type: String, message: String, result: JsResult, default: String? = null): Boolean {
    val person = tab.hostId != null && tab.interactive &&
      tab.interactionOrigin.isPersonOwned(mountedInteractive = true, nowMs = SystemClock.uptimeMillis())
    if ((!pool.isForeground && !person) || pool.ledger.state(tab.id) != TabState.LIVE || tab.view !== view) { result.cancel(); return true }
    val document = tab.documentId
    if (document == null || !tab.document.isDone) { result.cancel(); return true }
    val existing = dialogs[tab.id]
    if (existing != null && existing.page.document == document) {
      existing.completion = { accept, text -> if (!accept) result.cancel() else if (result is JsPromptResult) result.confirm(text ?: "") else result.confirm() }
      existing.default = default
      return true
    }
    cancelDialog(tab)
    val page = PageDialog(pool.gate.epoch, tab.generation, document, person)
    val pending = Dialog(UUID.randomUUID().toString(), tab, page, { accept, text ->
      if (!accept) result.cancel() else if (result is JsPromptResult) result.confirm(text ?: "") else result.confirm()
    }, default)
    return present(pending,type,message)
  }

  /** The app draws a page's dialog, on this phone and on any other device that shows the page. */
  private fun present(pending: Dialog, type: String, message: String): Boolean {
    val tab = pending.tab
    dialogs[tab.id] = pending
    emit(pool.documentRef(tab) + mapOf("type" to "dialog", "dialog" to mapOf("id" to pending.id, "type" to type, "message" to message.take(10000), "surfaceId" to tab.id), "defaultText" to pending.default?.take(10000)))
    return true
  }

  /**
   * A mail, phone or message link the person tapped leaves for another app, so they are asked first, and
   * told what it opens. A page can ask once for each touch, and nobody else's touch counts.
   */
  fun leave(tab: NativeTab, link: String): Boolean {
    if (!BrowserUrlPolicy.opensOtherApp(link)) return false
    fun inFront() = pool.isForeground && tab.hostId != null && tab.interactive
    val owner = activity()?.takeIf { !it.isFinishing && !it.isDestroyed && it.window?.decorView?.windowToken != null } ?: return true
    if (link.length > 8192 || !tab.interactionOrigin.isPersonOwned(inFront(), SystemClock.uptimeMillis()) || !tab.interactionOrigin.spendTouch()) return true
    cancelDialog(tab)
    leaving?.second?.dismiss()
    val document = tab.documentId
    val question = AlertDialog.Builder(owner).setTitle("Open another app?").setMessage(link.take(200)).setNegativeButton("Cancel", null).setPositiveButton("Open") { _, _ ->
      val intent = Intent(Intent.ACTION_VIEW, Uri.parse(link)).addCategory(Intent.CATEGORY_BROWSABLE)
      if (inFront() && tab.documentId == document) try { owner.startActivity(intent) } catch (_: ActivityNotFoundException) { }
    }.create()
    leaving = tab to question
    question.setOnDismissListener { if (leaving?.second === question) leaving = null }
    question.show()
    return true
  }
  private fun complete(pending: Dialog, accept: Boolean, text: String?) {
    if (dialogs[pending.tab.id] !== pending) throw BrowserFailure("stale-dialog")
    if (!pending.page.current(pool.gate.epoch, pending.tab.generation, pending.tab.documentId)) { cancelDialog(pending.tab); throw BrowserFailure("stale-dialog") }
    dialogs.remove(pending.tab.id)
    pending.completion(accept, text ?: pending.default)
    emit(pool.documentRef(pending.tab) + mapOf("type" to "dialog", "dialog" to null, "dialogId" to pending.id))
  }
  fun protocolDialog(tab: NativeTab, pipe: String, params: org.json.JSONObject, completion: (Boolean, String?) -> Unit) {
    if (!pool.isForeground || pool.ledger.state(tab.id) != TabState.LIVE || tab.documentId == null || !tab.document.isDone) { completion(false,null); return }
    val existing = dialogs[tab.id]
    if (existing != null && existing.page.document == tab.documentId) { existing.pipe = pipe; return }
    cancelDialog(tab)
    val kind = params.optString("type")
    if (kind !in setOf("alert", "confirm", "prompt", "beforeunload")) { completion(false,null); return }
    val page = PageDialog(pool.gate.epoch, tab.generation, tab.documentId!!, false)
    present(Dialog(UUID.randomUUID().toString(), tab, page, completion, params.optString("defaultPrompt"), pipe),kind,params.optString("message"))
  }
  fun cancelProtocol(tab: NativeTab, pipe: String) { if (dialogs[tab.id]?.pipe == pipe) cancelDialog(tab) }
  fun cancelDialogs() { dialogs.values.map { it.tab }.toList().forEach(::cancelDialog) }
  fun protocolClosed(tab: NativeTab, pipe: String) {
    val pending = dialogs[tab.id]?.takeIf { it.pipe == pipe } ?: return
    dialogs.remove(tab.id)
    emit(pool.documentRef(tab) + mapOf("type" to "dialog", "dialog" to null, "dialogId" to pending.id))
  }
  fun hasDialog(tab: NativeTab) = dialogs.containsKey(tab.id) || leaving?.first === tab
  fun hasChooser(tab: NativeTab) = choosers.containsKey(tab.id)
  fun respond(input: DialogRecord) {
    pool.gate.execute(input.epoch) {
      val execute: () -> Unit = {
        val tab = pool.check(input, true)
        val pending = dialogs[tab.id]?.takeIf { it.id == input.dialogId } ?: throw BrowserFailure("stale-dialog")
        if (input.channelId != null) {
          tab.interactionOrigin.recordRemoteInteraction(SystemClock.uptimeMillis())
        }
        complete(pending, input.accept, input.promptText)
      }
      val channelId = input.channelId
      if (channelId != null) {
        val authority = PhoneBrowserNative.authority ?: throw BrowserFailure("forbidden")
        authority.withViewer(input.epoch, channelId, input.sessionId, true, execute)
      } else {
        execute()
      }
    }
  }
  fun upload(input: UploadRecord): List<Map<String, Any>> {
    val tab = pool.check(input, true)
    val pending = choosers[tab.id]?.takeIf { !it.page.person && it.id == input.chooserId && it.page.current(input.epoch, tab.generation, tab.documentId) } ?: throw BrowserFailure("stale-document")
    if (pending.params.mode != WebChromeClient.FileChooserParams.MODE_OPEN_MULTIPLE && input.stagedFileIds.size > 1) throw BrowserFailure("too-large")
    val chosen = files.choose(input.sessionId, input.stagedFileIds)
    choosers.remove(tab.id)
    if (picker === pending) picker = null
    pending.callback.onReceiveValue(chosen.map { it.first }.toTypedArray())
    return chosen.mapIndexed { i, file -> mapOf("fileId" to input.stagedFileIds[i], "name" to file.second, "size" to file.third) }
  }
  fun pickerResult(code: Int, result: Int, data: Intent?) {
    if (code != PICKER_CODE) return
    val pending = picker ?: return
    picker = null
    if (choosers[pending.tab.id] !== pending) return
    choosers.remove(pending.tab.id)
    val current = pending.page.current(pool.gate.epoch, pending.tab.generation, pending.tab.documentId) && pool.tabs[pending.tab.id] === pending.tab && pending.tab.view != null
    val selected = if (current && result == Activity.RESULT_OK) {
      val clips = data?.clipData
      if (clips != null) Array(clips.itemCount.coerceAtMost(32)) { clips.getItemAt(it).uri } else data?.data?.let { arrayOf(it) }
    } else null
    pending.callback.onReceiveValue(selected?.filter { it.scheme == "content" }?.toTypedArray())
  }
  private fun cancelDialog(tab: NativeTab) {
    leaving?.takeIf { it.first === tab }?.second?.dismiss()
    val old = dialogs.remove(tab.id) ?: return
    old.completion(false, null)
    emit(pool.ref(tab) + mapOf("type" to "dialog", "documentId" to old.page.document, "geometryRevision" to tab.geometryRevision, "dialog" to null, "dialogId" to old.id))
  }
  private fun cancelChooser(tab: NativeTab) { choosers.remove(tab.id)?.let { if (picker === it) picker = null; it.callback.onReceiveValue(null) } }
  fun retire(tab: NativeTab) { cancelDialog(tab); cancelChooser(tab) }
  fun suspend(tab: NativeTab) { cancelDialog(tab); if (choosers[tab.id]?.page?.survivesFence() != true) cancelChooser(tab) }
  fun fence(fullSuspend: Boolean = false, cancelPersonChooser: Boolean = false) {
    leaving?.second?.dismiss()
    dialogs.values.filter { it.page.shouldCancelOnFence(fullSuspend) }.map { it.tab }.toList().forEach(::cancelDialog)
    choosers.values.filter { it.page.shouldCancelOnFence(fullSuspend, cancelPersonChooser) }.map { it.tab }.toList().forEach(::cancelChooser)
  }
  fun stop() { leaving?.second?.dismiss(); dialogs.values.map { it.tab }.toList().forEach(::cancelDialog); choosers.values.map { it.tab }.toList().forEach(::cancelChooser) }
}
