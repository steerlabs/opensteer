package com.opensteer.phonebrowser

import android.app.Activity
import android.content.Context
import android.content.ContextWrapper
import android.content.MutableContextWrapper
import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Paint
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.os.Message
import android.os.SystemClock
import android.view.View
import android.view.ViewGroup
import android.view.inputmethod.EditorInfo
import android.webkit.SslErrorHandler
import android.net.http.SslError
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebView
import android.webkit.WebViewClient
import android.webkit.WebChromeClient
import android.webkit.RenderProcessGoneDetail
import android.webkit.WebResourceError
import android.webkit.WebSettings
import android.view.inputmethod.InputConnection
import android.view.WindowInsets
import android.os.Build
import android.widget.FrameLayout
import androidx.webkit.WebViewCompat
import androidx.webkit.WebMessageCompat
import expo.modules.kotlin.AppContext
import expo.modules.kotlin.views.ExpoView
import org.json.JSONObject
import java.io.ByteArrayInputStream
import java.util.UUID
import java.util.concurrent.CompletableFuture
import java.util.concurrent.TimeUnit
import kotlin.math.roundToInt

internal data class BrowserAnchor(val marker: String?, val top: Double, val horizontal: Double, val vertical: Double, val viewportWidth: Double = 0.0, val viewportHeight: Double = 0.0)

internal class NativeTab(val id: String, val profileName: String, var url: String, val width: Int, val height: Int) {
  val pageClose = PageClose()
  val interactionOrigin = TabInteractionOrigin()
  var lastPicture: Bitmap? = null
  @Volatile var downloadRequestUrl = ""
  @Volatile var downloadRequestMethod = ""
  @Volatile var live = false
  var creating = true
  var published = false
  val pendingEvents = linkedMapOf<String, Map<String, Any?>>()
  var sessionId = ""
  var allocationEpoch = -1
  var storeHandle = ""
  @Volatile var generation = 1
  var revision = 0L
  var captureRevision = 0L
  var navigationId: String? = null
  var interactive = true
  var targetPath: String? = null
  var committedUrl = "about:blank"
  var title = ""
  /** What the page paints behind itself, `#rrggbb`. The last page's until the next one says its own. */
  var pageColor: String? = null
  var canGoBack = false
  var canGoForward = false
  var contextId = UUID.randomUUID().toString()
  var editor: EditorInfo? = null
  var connection: InputConnection? = null
  var compositionStart: Int? = null
  var pointerDown = 0L
  var geometry: List<Number> = emptyList()
  var rendererGeometry: List<Double> = emptyList()
  var geometryPending = false
  val inputSequences = InputSequences()
  var view: WebView? = null
  @Volatile var documentId: String? = null
  @Volatile var document = CompletableFuture<Unit>()
  var navigationVersion = 0
  var committedVersion = -1
  var hostId: String? = null
  var presented: PhoneBrowserPoolHost? = null
  var presentationGeneration = -1
  @Volatile var geometryRevision = 0L
  var loading = false
  /** A page opened this tab, and WebView has not yet said where it goes. */
  var opening = false
  /** The page here starts to load another one, and WebView has not yet said which. */
  var departing = false
  val navigation = BrowserNavigation()
  val failed get() = navigation.error != null
  var progress: Double? = null
  val progressCoalescer = ProgressCoalescer()
  var progressRunnable: Runnable? = null
  var latestRawProgress = 0
  var history: Map<String, Any>? = null
  var historyKey: HistorySnapshotKey? = null
  var historyVersion = 0
  var lastEmittedHistoryVersion = -1
  var lastBroadcastFingerprint: TabMetadataFingerprint? = null
  var globalLayoutListener: android.view.ViewTreeObserver.OnGlobalLayoutListener? = null
  /** Back, Forward and scroll of a page whose view was let go. */
  var savedState: Bundle? = null
  var restoreAnchor: BrowserAnchor? = null
  /** The system ended this page's process while the app was away. It loads again on return. */
  var processGone = false
  val revival = PageRevival()
  var anchor = BrowserAnchor(null, 0.0, 0.0, 0.0)
  var ackBridge = ""
  /** Takes what the page writes to its console, while an agent's debugger looks for this page. */
  var hears: ((String) -> Boolean)? = null
  val bootstrap = "https://phone-browser.invalid/blank/" + UUID.randomUUID()
}

internal class PhoneBrowserPool(
  private val context: Context,
  private val activity: () -> Activity?,
  val gate: EpochGate,
  private val emit: (String, Map<String, Any?>) -> Unit
) {
  val main = Handler(Looper.getMainLooper())
  private val appContext: Context = context.applicationContext ?: context
  val ledger = PoolLedger()
  val tabs = linkedMapOf<String, NativeTab>()
  private val hostRegistry = HostRegistry<PhoneBrowserPoolHost>()
  private val pictures = linkedSetOf<PhoneBrowserPicture>()
  private var covered: FrameLayout? = null
  private var privacyCover: View? = null
  private var foreground = true
  val isForeground get() = foreground
  private var pictureScheduled = false
  private data class RendererWait(val tab: NativeTab, val documentId: String?, val epoch: Int, val ready: CompletableFuture<Unit>)
  private val rendererWaits = mutableMapOf<String, RendererWait>()
  var onConstruct: ((NativeTab, WebView) -> Unit)? = null
  var onEditingContextChanged: ((NativeTab) -> Unit)? = null
  /** Any change `changed` publishes, the tab's geometry among them. */
  var onChanged: ((NativeTab) -> Unit)? = null
  var onDocumentRetired: ((NativeTab) -> Unit)? = null
  var onSuspended: ((NativeTab) -> Unit)? = null
  var onTabRemoved: ((NativeTab) -> CompletableFuture<*>?)? = null
  var onViewDestroyed: ((NativeTab) -> Unit)? = null
  var onOpenTab: ((NativeTab, String) -> Unit)? = null
  var onLeave: ((NativeTab, String) -> Unit)? = null
  var fixture: ((String) -> String?)? = null

  fun register(host: PhoneBrowserPoolHost) {
    val ready = hostRegistry.register(
      id = host.hostId,
      host = host,
      attached = host.isAttachedToWindow,
      ready = host.isAttachedToWindow && host.width > 0 && host.height > 0,
    )
    if (ready) host.ready()
  }

  fun detach(host: PhoneBrowserPoolHost) {
    hostRegistry.detach(host)
    tabs.values.filter { host.holds(it.view) }.forEach { tab ->
      parkOrCover(tab, preferCovered = foreground)
    }
  }

  fun <Result> ui(epoch: Int, action: () -> Result): Result {
    val response = CompletableFuture<Result>()
    val deadline = RequestDeadline.current()
    val run = Runnable {
      try { response.complete(gate.execute(epoch) { RequestDeadline.within(deadline) { if (response.isDone) throw BrowserFailure("timeout"); action() } }) }
      catch (error: Throwable) { response.completeExceptionally(error) }
    }
    if (Looper.myLooper() == Looper.getMainLooper()) run.run() else main.post(run)
    return try { await(response) } catch (error: Throwable) { response.completeExceptionally(error); throw error }
  }

  fun <Result> await(future: CompletableFuture<Result>): Result {
    return try { future.get(RequestDeadline.remaining(), TimeUnit.MILLISECONDS) }
    catch (error: java.util.concurrent.TimeoutException) { throw BrowserFailure("timeout") }
    catch (error: java.util.concurrent.ExecutionException) { throw error.cause ?: BrowserFailure("native-failure") }
  }

  fun evaluate(tab: NativeTab, epoch: Int, script: String): String {
    val document = tab.document
    await(document)
    val documentId = tab.documentId ?: throw BrowserFailure("target-not-ready")
    val response = CompletableFuture<String>()
    ui(epoch) {
      if (tab.document !== document || tab.documentId != documentId) throw BrowserFailure("stale-document")
      tab.view?.evaluateJavascript(script) { value ->
        try {
          gate.check(epoch)
          if (tab.document !== document || tab.documentId != documentId) throw BrowserFailure("stale-document")
          response.complete(value)
        } catch (error: Throwable) { response.completeExceptionally(error) }
      } ?: throw BrowserFailure("target-suspended")
    }
    return await(response)
  }

  fun create(epoch: Int, tabId: String, profile: String, width: Int, height: Int, url: String? = null,
    sessionId: String = "", storeHandle: String = "", retained: Boolean = false, navigationId: String? = null,
    profileValidated: Boolean = false): NativeTab = ui(epoch) {
    if (retained) ledger.reserve(tabId) else ledger.create(tabId)
    val tab = NativeTab(tabId, profile, url ?: "about:blank", width, height)
    tab.live = !retained
    tab.sessionId = sessionId
    tab.storeHandle = storeHandle
    tab.allocationEpoch = epoch
    tabs[tabId] = tab
    try {
      construct(tab, coveredPlace = !retained, profileValidated = profileValidated)
      if (retained) retainAllocated(tab)
      load(tab, tab.url, navigationId)
      tab
    } catch (error: Throwable) {
      destroyNow(tabId)
      throw error
    }
  }

  private fun retainAllocated(tab: NativeTab, next: String? = null) {
    for (id in ledger.retain(tab.id, next)) {
      val discarded = tabs.getValue(id)
      destroyView(discarded)
      changed(discarded)
    }
  }

  /** Loads an address. In a new view, the page comes back as the view before it left it. */
  fun load(tab: NativeTab, url: String, id: String? = null) {
    val address = if (url == "about:blank") tab.bootstrap else url
    val restored = tab.savedState?.let { tab.view!!.restoreState(it) }?.currentItem?.url
    tab.savedState = null
    if (restored != null) updateHistory(tab)
    beginNavigation(tab, url, id)
    // A restored view loads the page it was on by itself.
    if (restored != address) tab.view!!.loadUrl(address)
  }

  fun resetProgress(tab: NativeTab) {
    tab.progressRunnable?.let(main::removeCallbacks)
    tab.progressRunnable = null
    tab.progressCoalescer.reset()
  }

  fun beginNavigation(tab: NativeTab, url: String, id: String? = null) {
    retireDocument(tab)
    resetProgress(tab)
    tab.navigation.begin(url)
    tab.navigationId = id
    tab.opening = false
    tab.departing = false
    tab.loading = true
    tab.progress = 0.0
    changed(tab)
  }

  /** The page starts to load another one. It stays, with its address, until that one's server answers. */
  fun departs(tab: NativeTab) {
    resetProgress(tab)
    tab.departing = true
    tab.loading = true
    tab.progress = 0.0
    changed(tab)
  }

  fun settleCancelledNavigation(tab: NativeTab) {
    resetProgress(tab)
    tab.navigation.stop()
    tab.restoreAnchor = null
    tab.navigationId = null
    tab.opening = false
    tab.departing = false
    tab.loading = false
    tab.progress = null
    if (tab.documentId != null) tab.document.complete(Unit)
    changed(tab)
  }

  fun stopLoading(tab: NativeTab) {
    tab.view?.stopLoading()
    settleCancelledNavigation(tab)
  }

  private fun displayUrl(tab: NativeTab, url: String) = if (url == tab.bootstrap) "about:blank" else url

  private fun failed(tab: NativeTab, version: Long, address: String, code: Int, detail: String) {
    if (!tab.navigation.fail(version, displayUrl(tab, address), code, detail)) return
    if (!tab.failed) return stopLoading(tab)
    resetProgress(tab)
    val id = tab.navigationId ?: UUID.randomUUID().toString()
    tab.navigationId = null
    tab.loading = false
    tab.progress = null
    tab.restoreAnchor = null
    tab.document.completeExceptionally(BrowserFailure("navigation-failed"))
    changed(tab, "navigationFailed", mapOf("navigationId" to id))
  }

  /**
   * A page that came from a form cannot be brought back without sending the form again. That can repeat a
   * purchase, so its address is visited instead, in its place in Back and Forward.
   */
  private fun visitAfresh(tab: NativeTab, view: WebView, address: String) {
    beginNavigation(tab, address, tab.navigationId)
    view.evaluateJavascript("location.replace(${JSONObject.quote(address)})", null)
  }

  private fun construct(tab: NativeTab, coveredPlace: Boolean = true, profileValidated: Boolean = false) {
    if (!profileValidated && tab.storeHandle.isNotEmpty()) {
      val serving = BrowserStartup.profiles?.serving(tab.storeHandle) ?: throw BrowserFailure("profile-missing")
      if (serving.name != tab.profileName) throw BrowserFailure("forbidden")
    }
    BrowserStartup.firstViewCreated = true
    tab.documentId = null
    tab.navigationVersion++
    val browser = object : WebView(MutableContextWrapper(appContext)) {
      override fun overScrollBy(deltaX: Int, deltaY: Int, scrollX: Int, scrollY: Int, scrollRangeX: Int, scrollRangeY: Int, maxOverScrollX: Int, maxOverScrollY: Int, isTouchEvent: Boolean): Boolean {
        tab.presented?.overscrolled(deltaY, scrollY)
        return super.overScrollBy(deltaX, deltaY, scrollX, scrollY, scrollRangeX, scrollRangeY, maxOverScrollX, maxOverScrollY, isTouchEvent)
      }
      override fun onSizeChanged(w: Int, h: Int, oldW: Int, oldH: Int) { super.onSizeChanged(w, h, oldW, oldH); changedGeometry(tab) }
      override fun onApplyWindowInsets(insets: WindowInsets): WindowInsets { changedGeometry(tab); return super.onApplyWindowInsets(insets) }
      override fun onCreateInputConnection(info: EditorInfo): InputConnection? {
        val connection = super.onCreateInputConnection(info)
        tab.compositionStart = null
        tab.connection = connection
        tab.editor = if (connection == null) null else info
        tab.contextId = UUID.randomUUID().toString()
        if (tab.documentId != null && tab.document.isDone) onEditingContextChanged?.invoke(tab)
        return connection
      }
    }
    tab.view = browser
    WebViewCompat.setProfile(browser, tab.profileName)
    tab.ackBridge = "__opensteerFrame_" + UUID.randomUUID().toString().replace("-", "")
    WebViewCompat.addWebMessageListener(browser, tab.ackBridge, setOf("*"), WebViewCompat.WebMessageListener { source, message, _, mainFrame, _ ->
      if (!mainFrame || source !== tab.view || message.type != WebMessageCompat.TYPE_STRING) return@WebMessageListener
      val token = message.data ?: return@WebMessageListener
      if (token == "geometry") { observeGeometry(tab); return@WebMessageListener }
      if (token == "color") { tab.view?.let { readColor(tab, it) }; return@WebMessageListener }
      if (token == "focus") {
        tab.connection?.finishComposingText(); tab.connection = null; tab.editor = null; tab.compositionStart = null
        tab.contextId = UUID.randomUUID().toString(); onEditingContextChanged?.invoke(tab)
        return@WebMessageListener
      }
      if (token.length > 64) return@WebMessageListener
      val pending = rendererWaits[token] ?: return@WebMessageListener
      if (pending.tab !== tab) return@WebMessageListener
      rendererWaits.remove(token)
      try {
        gate.check(pending.epoch)
        if (tab.documentId != pending.documentId) throw BrowserFailure("stale-document")
        pending.ready.complete(Unit)
      } catch (error: Throwable) { pending.ready.completeExceptionally(error) }
    })
    browser.settings.javaScriptEnabled = true
    browser.settings.domStorageEnabled = true
    browser.settings.allowFileAccess = false
    browser.settings.allowContentAccess = false
    browser.settings.mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
    browser.settings.setGeolocationEnabled(false)
    browser.settings.setSupportMultipleWindows(true)
    browser.settings.javaScriptCanOpenWindowsAutomatically = false
    browser.settings.setSupportZoom(true)
    browser.settings.builtInZoomControls = true
    browser.settings.displayZoomControls = false
    browser.settings.useWideViewPort = true
    browser.settings.loadWithOverviewMode = true
    val layoutListener = android.view.ViewTreeObserver.OnGlobalLayoutListener { if (tab.view === browser) changedGeometry(tab) }
    tab.globalLayoutListener = layoutListener
    browser.viewTreeObserver.addOnGlobalLayoutListener(layoutListener)
    browser.settings.mediaPlaybackRequiresUserGesture = true
    browser.setBackgroundColor(Color.WHITE)
    onConstruct?.invoke(tab, browser)
    browser.webViewClient = object : WebViewClient() {
      override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
        if (BrowserUrlPolicy.opensInPage(request.url.toString())) return false
        if (request.hasGesture()) onLeave?.invoke(tab, request.url.toString())
        // Only settle a pre-commit redirect (before onPageStarted); once started, the page has
        // already committed and is only awaiting first paint.
        if (request.isForMainFrame && request.isRedirect &&
          tabs[tab.id] === tab && tab.view === view && tab.navigation.isPendingPreCommit) {
          settleCancelledNavigation(tab)
        }
        return true
      }
      override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse? {
        if (request.isForMainFrame) { tab.downloadRequestUrl = request.url.toString(); tab.downloadRequestMethod = request.method }
        val content = if (request.url.toString() == tab.bootstrap) "<!doctype html><meta name='viewport' content='width=device-width,initial-scale=1'><title></title>"
          else fixture?.invoke(request.url.toString()) ?: return null
        return WebResourceResponse("text/html", "UTF-8", ByteArrayInputStream(content.toByteArray()))
      }
      override fun onPageStarted(view: WebView, url: String, favicon: Bitmap?) {
        if (tabs[tab.id] !== tab || tab.view !== view) return
        val target = displayUrl(tab, url)
        if (!tab.navigation.matches(target)) {
          // Redirects and links start a new main-frame attempt. A callback for a
          // superseded URL cannot take over a newer app-issued request.
          // It names no address once a page has written into the tab it opened: what shows there is blank.
          if (tab.navigation.isPendingPreCommit && (view.url ?: "about:blank") != url) return
          beginNavigation(tab, target, tab.navigationId)
        }
        tab.navigation.markStarted()
      }
      override fun onPageCommitVisible(view: WebView, url: String) {
        if (tabs[tab.id] !== tab || tab.view !== view) return
        if (tab.committedVersion == tab.navigationVersion ||
          !tab.navigation.finish(tab.navigation.startedAttempt, displayUrl(tab, url))) return
        tab.committedVersion = tab.navigationVersion
        if (tab.document.isCompletedExceptionally) tab.document = CompletableFuture()
        tab.documentId = UUID.randomUUID().toString()
        tab.url = displayUrl(tab, url)
        tab.committedUrl = tab.url
        tab.geometryRevision++
        tab.document.complete(Unit)
        val bridge = JSONObject.quote(tab.ackBridge)
        view.evaluateJavascript("""(()=>{const channel=window[$bridge];const changed=()=>channel.postMessage('geometry');const active=()=>{let e=document.activeElement;while(e&&e.shadowRoot&&e.shadowRoot.activeElement)e=e.shadowRoot.activeElement;return e};const editable=(e)=>!!e&&(e.isContentEditable||((e.tagName==='TEXTAREA'||(e.tagName==='INPUT'&&!['button','checkbox','color','file','hidden','image','radio','range','reset','submit'].includes((e.type||'text').toLowerCase())))&&!e.readOnly&&!e.disabled));addEventListener('resize',changed,{passive:true});addEventListener('scroll',changed,{passive:true});if(window.visualViewport){visualViewport.addEventListener('resize',changed,{passive:true});visualViewport.addEventListener('scroll',changed,{passive:true})}addEventListener('focusin',()=>channel.postMessage('focus'));addEventListener('focusout',()=>setTimeout(()=>{if(!editable(active()))channel.postMessage('focus')},0));changed()})()""", null)
        readColor(tab, view)
        view.evaluateJavascript(PageColor.watch(bridge), null)
        schedulePictures()
        updateHistory(tab, view)
        changed(tab, "documentChanged")
        val id = tab.navigationId ?: UUID.randomUUID().toString()
        tab.navigationId = null
        changed(tab, "navigationCommitted", mapOf("navigationId" to id))
      }
      override fun onPageFinished(view: WebView, url: String) {
        // Pre-commit cancellations without onReceivedError (e.g. HTTP 204 or custom-scheme redirect).
        if (tabs[tab.id] === tab && tab.view === view &&
          tab.navigation.canSettlePreCommitFinish(
            displayUrl(tab, url),
            view.url?.let { displayUrl(tab, it) },
          )) {
          settleCancelledNavigation(tab)
          return
        }
        // Retained WebViews may finish offscreen before a frame is visible.
        // The attempt check in onPageCommitVisible also deduplicates a later frame.
        // A tab another page has written into has no address, and is finished as a blank one.
        if (tab.navigation.pending != null && (view.url ?: "about:blank") == url) onPageCommitVisible(view, url)
        if (tabs[tab.id] !== tab || tab.view !== view || tab.failed ||
          tab.navigation.pending != null || tab.committedVersion != tab.navigationVersion ||
          displayUrl(tab, url) != tab.committedUrl) return
        resetProgress(tab)
        tab.loading = false
        tab.progress = null
        tab.restoreAnchor?.let { anchor ->
          val scale = view.scale.toDouble().coerceAtLeast(0.01)
          view.scrollTo((anchor.horizontal * scale).roundToInt(), (anchor.vertical * scale).roundToInt())
        }
        tab.restoreAnchor = null
        readColor(tab, view)
        updateHistory(tab, view)
        changed(tab)
      }
      override fun doUpdateVisitedHistory(view: WebView, url: String, isReload: Boolean) {
        if (tab.view !== view || view.url != url || tab.failed || tab.navigation.pending != null) return
        tab.url = displayUrl(tab, url)
        updateHistory(tab, view)
        changed(tab)
      }
      override fun onReceivedError(view: WebView, request: WebResourceRequest, error: WebResourceError) {
        if (!request.isForMainFrame || tab.view !== view) return
        // The page came from a form and was not kept.
        if ("ERR_CACHE_MISS" in error.description && tab.navigation.matches(request.url.toString())) return visitAfresh(tab, view, request.url.toString())
        failed(tab, tab.navigation.activeAttempt, request.url.toString(), error.errorCode, error.description.toString())
      }
      override fun onFormResubmission(view: WebView, dontResend: Message, resend: Message) {
        dontResend.sendToTarget()
        if (tab.view === view) visitAfresh(tab, view, tab.navigation.pending ?: tab.url)
      }
      override fun onReceivedSslError(view: WebView, handler: SslErrorHandler, error: SslError) {
        handler.cancel()
        if (tab.view === view) failed(tab, tab.navigation.activeAttempt, error.url, ERROR_FAILED_SSL_HANDSHAKE, "SSL error " + error.primaryError)
      }
      override fun onScaleChanged(view: WebView, oldScale: Float, newScale: Float) { changedGeometry(tab) }
      override fun onRenderProcessGone(view: WebView, detail: RenderProcessGoneDetail): Boolean {
        if (tab.view !== view) return true
        rendererGone(tab)
        return true
      }
    }
    if (coveredPlace) moveCovered(tab)
    tab.document = CompletableFuture()
  }

  /**
   * The system takes a page's process back whenever it needs the memory, most often while nobody is
   * looking, and the view goes with it. A page in use gets a new view and loads again at once. Any
   * other loads again when it is next shown.
   */
  private fun rendererGone(tab: NativeTab) {
    val address = tab.navigation.pending ?: tab.navigation.failedUrl ?: tab.url
    val wasLive = tab.live
    val host = tab.presented
    val hostId = tab.hostId
    if (wasLive) tab.view?.let { tab.anchor = scrolled(it) }
    destroyView(tab)
    tab.url = address
    if (!wasLive) ledger.discard(tab.id)
    else try {
      construct(tab, coveredPlace = host == null)
      tab.live = true
      if (host != null) {
        val fresh = tab.view!!
        liveActivity(host.context)?.let { bindContext(fresh, it) } ?: unbindContext(fresh)
        host.present(tab, fresh)
        tab.hostId = hostId
      }
      if (!foreground) tab.processGone = true
      else if (tab.revival.reloads(SystemClock.uptimeMillis())) comeBack(tab)
      else tab.navigation.crash(address)
    } catch (_: Throwable) {
      destroyView(tab)
      ledger.discard(tab.id)
    }
    changed(tab)
  }

  /** Loads a page again in a new view, back where it was scrolled. */
  private fun comeBack(tab: NativeTab) {
    tab.processGone = false
    tab.restoreAnchor = tab.anchor
    load(tab, tab.navigation.failedUrl ?: tab.url)
  }

  private fun scrolled(browser: WebView): BrowserAnchor {
    val scale = browser.scale.toDouble().coerceAtLeast(0.01)
    return BrowserAnchor(null, 0.0, browser.scrollX / scale, browser.scrollY / scale, browser.width / scale, browser.height / scale)
  }

  /** A tab opened from a page, beside it and in its profile. */
  fun openTab(epoch: Int, tabId: String, opener: NativeTab, url: String, begin: (NativeTab) -> Unit): NativeTab = ui(epoch) {
    ledger.reserve(tabId)
    val tab = NativeTab(tabId, opener.profileName, url, opener.view?.width ?: opener.width, opener.view?.height ?: opener.height)
    tab.live = false; tab.sessionId = opener.sessionId; tab.storeHandle = opener.storeHandle; tab.allocationEpoch = epoch
    tabs[tabId] = tab
    try {
      construct(tab, false)
      retainAllocated(tab)
      begin(tab)
      tab
    } catch (error: Throwable) { destroyNow(tabId); throw error }
  }

  /** Loads an address and waits until the page is painted. Chromium drops every touch before that. */
  fun navigate(epoch: Int, tabId: String, url: String) {
    val tab = live(tabId)
    await(tab.document)
    ui(epoch) { load(tab, url) }
    await(tab.document)
    visual(epoch, tab)
  }

  fun canTakeFocus(browser: WebView): Boolean {
    val owner = liveActivity() ?: return false
    if (!owner.window.decorView.hasWindowFocus()) return false
    val focused = owner.currentFocus ?: return true
    var current: View? = focused
    while (current != null) { if (current === browser) return true; current = current.parent as? View }
    return !focused.isShown || !focused.onCheckIsTextEditor()
  }

  fun live(tabId: String): NativeTab {
    val tab = tabs[tabId] ?: throw BrowserFailure("target-closed")
    if (ledger.state(tabId) != TabState.LIVE || tab.view == null) throw BrowserFailure("target-suspended")
    return tab
  }

  fun anchor(epoch: Int, tab: NativeTab): BrowserAnchor {
    val marker = UUID.randomUUID().toString()
    val observed = JSONObject(evaluate(tab, epoch, """(()=>{const element=document.elementFromPoint(Math.min(innerWidth-1,20),Math.min(innerHeight-1,2));if(element)element.setAttribute('data-opensteer-anchor',${JSONObject.quote(marker)});return {found:!!element,top:element?element.getBoundingClientRect().top:0,horizontal:scrollX,vertical:scrollY,width:innerWidth,height:innerHeight}})()"""))
    return BrowserAnchor(if (observed.getBoolean("found")) marker else null, observed.getDouble("top"), observed.getDouble("horizontal"), observed.getDouble("vertical"), observed.getDouble("width"), observed.getDouble("height")).also { tab.anchor = it }
  }

  fun rendererSignal(epoch: Int, tab: NativeTab, script: (String) -> String): CompletableFuture<Unit> {
    val token = UUID.randomUUID().toString()
    val ready = CompletableFuture<Unit>()
    val expiration = Runnable { ready.completeExceptionally(BrowserFailure("timeout")) }
    main.postDelayed(expiration,10000)
    ready.whenComplete { _, _ -> main.removeCallbacks(expiration); main.post { rendererWaits.remove(token) } }
    ui(epoch) { rendererWaits[token] = RendererWait(tab, tab.documentId, epoch, ready) }
    evaluate(tab,epoch,script(token))
    return ready
  }

  private fun armResize(epoch: Int, tab: NativeTab, anchor: BrowserAnchor): CompletableFuture<Unit> = rendererSignal(epoch,tab) { token ->
    """(()=>{const resized=()=>{if(Math.abs(innerWidth-${anchor.viewportWidth})<0.1&&Math.abs(innerHeight-${anchor.viewportHeight})<0.1)return;window.removeEventListener('resize',resized);visualViewport.removeEventListener('resize',resized);requestAnimationFrame(()=>window[${JSONObject.quote(tab.ackBridge)}].postMessage(${JSONObject.quote(token)}))};window.addEventListener('resize',resized);visualViewport.addEventListener('resize',resized);return true})()"""
  }

  private fun visual(epoch: Int, tab: NativeTab) {
    val ready = CompletableFuture<Unit>()
    ui(epoch) {
      tab.view!!.postVisualStateCallback(SystemClock.uptimeMillis(), object : WebView.VisualStateCallback() {
        override fun onComplete(requestId: Long) { ready.complete(Unit) }
      })
      tab.view!!.invalidate()
    }
    await(ready)
    gate.check(epoch)
  }

  fun restore(epoch: Int, tab: NativeTab, anchor: BrowserAnchor) {
    visual(epoch, tab)
    val selector = "[data-opensteer-anchor='${anchor.marker}']"
    val position = JSONObject().put("top", anchor.top).put("vertical", anchor.vertical).put("horizontal", anchor.horizontal)
    evaluate(tab, epoch, """(()=>{const saved=$position;const element=document.querySelector(${JSONObject.quote(selector)});const beforeTop=element&&element.getClientRects().length?element.getBoundingClientRect().top:null;const beforeScroll=scrollY;const maximum=Math.max(0,document.documentElement.scrollHeight-innerHeight);const vertical=Math.max(0,Math.min(maximum,beforeTop===null?saved.vertical:scrollY+beforeTop-saved.top));const horizontal=Math.max(0,Math.min(saved.horizontal,document.documentElement.scrollWidth-innerWidth));scrollTo(horizontal,vertical);return {beforeTop,beforeScroll,wantedTop:saved.top,vertical,afterScroll:scrollY,afterTop:element?element.getBoundingClientRect().top:null,width:innerWidth,height:innerHeight,viewportTop:visualViewport.offsetTop,viewportPageTop:visualViewport.pageTop,viewportScale:visualViewport.scale}})()""")
    ui(epoch) { tab.geometryRevision++ }
    visual(epoch, tab)
  }

  fun mount(epoch: Int, tabId: String, hostId: String, generation: Int) {
    await(ui(epoch) { hostRegistry.awaitReady(hostId) })
    ui(epoch) {
      val tab = tabs[tabId] ?: throw BrowserFailure("target-closed")
      if (generation < tab.presentationGeneration) throw BrowserFailure("stale-presentation")
      val host = hostRegistry.get(hostId)?.takeIf { it.isAttachedToWindow } ?: throw BrowserFailure("host-not-ready")
      if (!foreground) throw BrowserFailure("foreground-required")
      // One page is shown at a time. The person is showing this one, so the last one gives way.
      ledger.shown?.takeIf { it != tabId }?.let { putAway(tabs.getValue(it), next = tabId) }
      revive(tab) { present(tab, host, hostId) }
      tab.presentationGeneration = generation
      ledger.show(tabId)
      schedulePictures()
    }
  }

  private fun present(tab: NativeTab, host: PhoneBrowserPoolHost, hostId: String) {
    val browser = tab.view!!
    val needsReattach = MountAttachmentPolicy.needsReattach(
      cachedTabId = host.currentTabId(),
      requestedTabId = tab.id,
      cachedHostId = tab.hostId,
      requestedHostId = hostId,
      actualParentMatchesHost = host.isPresenting(tab, browser),
    )
    val owner = liveActivity(host.context)
    if (needsReattach) {
      host.currentTabId()?.takeIf { it != tab.id }?.let { previousId ->
        tabs[previousId]?.let { previous ->
          if (host.holds(previous.view)) {
            previous.view?.let(::detachView)
            previous.hostId = null
          }
        }
      }
      detachView(browser)
      if (owner != null) bindContext(browser, owner) else unbindContext(browser)
      host.present(tab, browser)
    } else {
      if (owner != null) bindContext(browser, owner) else unbindContext(browser)
      host.ensurePresented(tab, browser)
    }
    size(browser, host.pageSize.first, host.pageSize.second)
    tab.hostId = hostId
  }

  fun retain(epoch: Int, tabId: String) {
    val tab = live(tabId)
    ui(epoch) { putAway(tab) }
  }

  /** Puts a live page away, still loaded, perhaps to make room for `next`. */
  private fun putAway(tab: NativeTab, next: String? = null) {
    onSuspended?.invoke(tab)
    tab.view?.let { browser ->
      tab.anchor = scrolled(browser)
      detachView(browser)
    }
    tab.hostId = null; tab.live = false
    retainAllocated(tab, next)
    changed(tab)
  }

  fun resume(epoch: Int, tabId: String) = ui(epoch) {
    val tab = tabs[tabId] ?: throw BrowserFailure("target-closed")
    if (!foreground) throw BrowserFailure("foreground-required")
    revive(tab, ::moveCovered)
    if (ledger.shown == tabId) ledger.show(null)
    schedulePictures()
  }

  /** Makes a page live in its place. One that cannot go there goes back to how it was. */
  private fun revive(tab: NativeTab, place: (NativeTab) -> Unit) {
    val previous = ledger.resume(tab.id)
    try {
      tab.live = true
      if (previous == TabState.DISCARDED) construct(tab, coveredPlace = false)
      // Its process may have ended in the background, before the tab was put away: its view is empty.
      if (previous == TabState.DISCARDED || tab.processGone) comeBack(tab)
      place(tab)
    } catch (error: Throwable) {
      when (previous) {
        TabState.LIVE -> Unit
        TabState.RETAINED -> putAway(tab)
        TabState.DISCARDED -> discard(tab.id)
      }
      throw error
    }
  }

  fun cover(epoch: Int, tabId: String) { val tab = live(tabId); anchor(epoch, tab); ui(epoch) { moveCovered(tab) } }

  fun park(epoch: Int, tabId: String) = ui(epoch) {
    val tab = tabs[tabId] ?: throw BrowserFailure("target-closed")
    tab.view?.let(::detachView)
    tab.hostId = null
  }

  /** Cleanly parks a still-live profile tab into RETAINED state for replacement-session adoption, preserving its live WebView and document. */
  fun parkLiveForAdoption(tab: NativeTab) {
    onSuspended?.invoke(tab)
    tab.live = false
    tab.connection?.finishComposingText(); tab.connection = null; tab.inputSequences.clear()
    tab.view?.let { browser ->
      tab.anchor = scrolled(browser)
      detachView(browser)
    }
    tab.hostId = null
    ledger.retain(tab.id).forEach { discarded -> destroyView(tabs.getValue(discarded)) }
  }

  private fun unwrapActivity(ctx: Context?): Activity? {
    var current = ctx
    while (current is ContextWrapper) {
      if (current is Activity) return current
      current = current.baseContext
    }
    return current as? Activity
  }

  private fun isActivityGone(ctx: Context?): Boolean {
    val owner = unwrapActivity(ctx) ?: return false
    return owner.isFinishing || owner.isDestroyed
  }

  private fun liveActivity(candidate: Context? = null): Activity? =
    activity()?.takeIf { !it.isFinishing && !it.isDestroyed }
      ?: unwrapActivity(candidate)?.takeIf { !it.isFinishing && !it.isDestroyed }

  private fun bindContext(browser: WebView, owner: Activity) {
    (browser.context as? MutableContextWrapper)?.baseContext = owner
  }

  private fun unbindContext(browser: WebView) {
    (browser.context as? MutableContextWrapper)?.baseContext = appContext
  }

  private fun ensureCoveredRoot(owner: Activity, decor: ViewGroup): FrameLayout {
    val existing = covered
    if (existing != null && existing.parent === decor && unwrapActivity(existing.context) === owner && !isActivityGone(existing.context)) {
      return existing
    }
    if (existing != null) {
      releaseCoveredRoot(existing)
    }
    return FrameLayout(owner).also { holder ->
      decor.addView(holder, 0, ViewGroup.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT))
      covered = holder
    }
  }

  private fun releaseCoveredRoot(holder: FrameLayout) {
    for (index in holder.childCount - 1 downTo 0) {
      val slot = holder.getChildAt(index) as? ViewGroup ?: continue
      for (childIndex in slot.childCount - 1 downTo 0) {
        val child = slot.getChildAt(childIndex)
        if (child is WebView) {
          slot.endViewTransition(child)
          slot.removeView(child)
          unbindContext(child)
        }
      }
    }
    holder.removeAllViews()
    (holder.parent as? ViewGroup)?.removeView(holder)
    if (covered === holder) covered = null
  }

  private fun releaseCoveredRootIfEmpty() {
    val holder = covered ?: return
    if (CoveredRootPolicy.shouldRelease(holder.childCount, isActivityGone(holder.context))) {
      releaseCoveredRoot(holder)
    }
  }

  /**
   * Non-throwing detachment helper for framework detach and lifecycle suspension callbacks:
   * keeps a live foreground tab covered only when a valid live Activity window exists, and
   * otherwise detaches cleanly and resets `MutableContextWrapper.baseContext` to `appContext`.
   */
  private fun parkOrCover(tab: NativeTab, preferCovered: Boolean) {
    val disposition = HostDetachPolicy.decide(
      foreground = preferCovered,
      tabLive = tab.live,
      hasLiveActivity = liveActivity() != null,
    )
    if (disposition == DetachDisposition.MOVE_COVERED && tryMoveCovered(tab)) {
      return
    }
    tab.view?.let(::detachView)
    tab.hostId = null
  }

  private fun tryMoveCovered(tab: NativeTab): Boolean {
    if (!foreground) return false
    val browser = tab.view ?: return true
    val owner = liveActivity() ?: return false
    val decor = owner.window?.decorView as? ViewGroup ?: return false
    val targetWidth = browser.width.takeIf { it > 0 } ?: tab.width
    val targetHeight = browser.height.takeIf { it > 0 } ?: tab.height
    if (targetWidth <= 0 || targetHeight <= 0) return false
    detachView(browser)
    val root = ensureCoveredRoot(owner, decor)
    bindContext(browser, owner)
    val slot = FrameLayout(owner)
    root.addView(slot, FrameLayout.LayoutParams(targetWidth, targetHeight))
    slot.addView(browser, FrameLayout.LayoutParams(-1, -1))
    slot.addView(View(owner).apply { setBackgroundColor(Color.BLACK) }, FrameLayout.LayoutParams(-1, -1))
    size(browser, targetWidth, targetHeight)
    slot.measure(View.MeasureSpec.makeMeasureSpec(browser.width, View.MeasureSpec.EXACTLY), View.MeasureSpec.makeMeasureSpec(browser.height, View.MeasureSpec.EXACTLY))
    slot.layout(0, 0, browser.width, browser.height)
    tab.hostId = null
    return true
  }

  private fun moveCovered(tab: NativeTab) {
    if (!tryMoveCovered(tab)) throw BrowserFailure("foreground-required")
  }

  /** Releases any covered root, privacy cover, registered hosts/pictures, or WebView `MutableContextWrapper` referencing [owner]. */
  fun releaseActivity(owner: Activity) {
    hostRegistry.purgeMatching { host -> unwrapActivity(host.context) === owner || isActivityGone(host.context) }
    pictures.removeAll { picture -> unwrapActivity(picture.context) === owner || isActivityGone(picture.context) }
    privacyCover?.let { cover ->
      if (unwrapActivity(cover.context) === owner || isActivityGone(cover.context)) {
        (cover.parent as? ViewGroup)?.removeView(cover)
        privacyCover = null
      }
    }
    covered?.let { holder ->
      if (unwrapActivity(holder.context) === owner || isActivityGone(holder.context)) {
        releaseCoveredRoot(holder)
      }
    }
    tabs.values.forEach { tab ->
      val browser = tab.view ?: return@forEach
      val base = (browser.context as? MutableContextWrapper)?.baseContext
      val boundToDestroyed = unwrapActivity(base) === owner || isActivityGone(base)
      val parentView = browser.parent as? View
      val parentDestroyed = parentView != null && (unwrapActivity(parentView.context) === owner || isActivityGone(parentView.context))
      if (parentDestroyed) {
        detachView(browser)
        tab.hostId = null
      } else if (boundToDestroyed) {
        unbindContext(browser)
      }
    }
  }

  fun resize(epoch: Int, tabId: String, width: Int, height: Int, validate: () -> Unit = {}) {
    val tab = live(tabId)
    val anchor = anchor(epoch, tab)
    val changedSize = ui(epoch) { tab.view!!.width != width || tab.view!!.height != height }
    val viewport = if (changedSize) armResize(epoch, tab, anchor) else null
    ui(epoch) { validate(); size(tab.view!!, width, height); tab.geometryRevision++ }
    if (viewport != null) await(viewport)
    restore(epoch, tab, anchor)
  }

  private fun size(view: WebView, width: Int, height: Int) {
    if (width <= 0 || height <= 0) throw BrowserFailure("invalid-viewport")
    (view.parent?.parent as? PageFrame)?.let { it.resize(width, height); return }
    view.measure(View.MeasureSpec.makeMeasureSpec(width, View.MeasureSpec.EXACTLY), View.MeasureSpec.makeMeasureSpec(height, View.MeasureSpec.EXACTLY))
    view.layout(0, 0, width, height)
  }


  fun ref(tab: NativeTab): Map<String, Any?> = mapOf("epoch" to gate.epoch, "sessionId" to tab.sessionId, "tabId" to tab.id, "generation" to tab.generation)
  fun documentRef(tab: NativeTab) = ref(tab) + mapOf("documentId" to tab.documentId, "geometryRevision" to tab.geometryRevision)
  private fun fingerprint(tab: NativeTab): TabMetadataFingerprint {
    val residency = if (tab.navigation.error?.get("kind") == "crashed") "crashed" else ledger.state(tab.id).name.lowercase()
    val width = tab.rendererGeometry.getOrNull(0)?.roundToInt() ?: ((tab.view?.width ?: tab.width) / (tab.view?.scale?.toDouble() ?: 1.0).coerceAtLeast(0.01)).roundToInt()
    val height = tab.rendererGeometry.getOrNull(1)?.roundToInt() ?: ((tab.view?.height ?: tab.height) / (tab.view?.scale?.toDouble() ?: 1.0).coerceAtLeast(0.01)).roundToInt()
    return TabMetadataFingerprint(
      generation = tab.generation,
      documentId = tab.documentId ?: "",
      geometryRevision = tab.geometryRevision,
      captureRevision = tab.captureRevision,
      title = tab.title,
      url = tab.navigation.failedUrl ?: tab.url,
      loading = tab.loading,
      navigationError = tab.navigation.error,
      pendingUrl = tab.navigation.pending,
      progressPercent = tab.progress?.let { (it.coerceIn(0.0, 1.0) * 100.0).roundToInt() },
      historyVersion = tab.historyVersion,
      residency = residency,
      canGoBack = tab.canGoBack,
      canGoForward = tab.canGoForward,
      width = width,
      height = height,
      pageColor = tab.pageColor,
    )
  }

  fun metadata(tab: NativeTab, includeHistory: Boolean = true): Map<String, Any?> {
    val result = linkedMapOf<String, Any?>(
      "generation" to tab.generation, "revision" to tab.revision, "documentId" to (tab.documentId ?: ""),
      "geometryRevision" to tab.geometryRevision, "captureRevision" to tab.captureRevision,
      "title" to tab.title, "url" to (tab.navigation.failedUrl ?: tab.url),
      "loading" to tab.loading, "navigationFailed" to tab.failed,
      "navigationError" to tab.navigation.error, "failedUrl" to tab.navigation.failedUrl,
      "pendingUrl" to tab.navigation.pending, "progress" to tab.progress,
      "residency" to (if (tab.navigation.error?.get("kind") == "crashed") "crashed" else ledger.state(tab.id).name.lowercase()),
      "canGoBack" to tab.canGoBack, "canGoForward" to tab.canGoForward, "pageColor" to tab.pageColor,
      "width" to (tab.rendererGeometry.getOrNull(0)?.roundToInt() ?: ((tab.view?.width ?: tab.width) / (tab.view?.scale?.toDouble() ?: 1.0).coerceAtLeast(0.01)).roundToInt()),
      "height" to (tab.rendererGeometry.getOrNull(1)?.roundToInt() ?: ((tab.view?.height ?: tab.height) / (tab.view?.scale?.toDouble() ?: 1.0).coerceAtLeast(0.01)).roundToInt()),
      "viewportScale" to (tab.rendererGeometry.getOrNull(2) ?: 1.0), "offsetX" to (tab.rendererGeometry.getOrNull(3) ?: 0.0), "offsetY" to (tab.rendererGeometry.getOrNull(4) ?: 0.0), "scrollX" to (tab.rendererGeometry.getOrNull(5) ?: 0.0), "scrollY" to (tab.rendererGeometry.getOrNull(6) ?: 0.0),
      "keyboardHeight" to (tab.geometry.lastOrNull() ?: 0), "nativeWidth" to (tab.view?.width ?: tab.width), "nativeHeight" to (tab.view?.height ?: tab.height),
    )
    if (includeHistory || tab.historyVersion != tab.lastEmittedHistoryVersion) {
      result["history"] = tab.history
      tab.lastEmittedHistoryVersion = tab.historyVersion
    }
    return result
  }

  fun changed(tab: NativeTab, name: String = "tabChanged", extra: Map<String, Any?> = emptyMap()) {
    if (tabs[tab.id] !== tab) return
    val next = fingerprint(tab)
    if (name == "tabChanged" && extra.isEmpty() && next == tab.lastBroadcastFingerprint) {
      tab.presented?.changed(tab)
      return
    }
    tab.lastBroadcastFingerprint = next
    tab.revision++
    val includeHistory = name == "navigationCommitted" || name == "navigationFailed" || name == "popup"
    emit(name, ref(tab) + mapOf("metadata" to metadata(tab, includeHistory = includeHistory)) + extra)
    tab.presented?.changed(tab)
    onChanged?.invoke(tab)
  }

  fun updateHistory(tab: NativeTab, view: WebView? = tab.view) {
    val browser = view ?: return
    val list = browser.copyBackForwardList()
    val index = list.currentIndex
    tab.canGoBack = index > 0 && list.getItemAtIndex(index - 1)?.url != tab.bootstrap
    tab.canGoForward = index >= 0 && index < list.size - 1
    if (index < 0) {
      if (tab.history != null || tab.historyKey != null) {
        tab.history = null
        tab.historyKey = null
        tab.historyVersion++
      }
      return
    }
    val keys = BrowserNavigation.historyWindow(index, list.size).mapNotNull { position ->
      val item = list.getItemAtIndex(position) ?: return@mapNotNull null
      if (item.url == tab.bootstrap && position != index) return@mapNotNull null
      HistoryEntryKey(position, displayUrl(tab, item.url).take(16384), item.title.orEmpty().take(1024))
    }
    val nextKey = HistorySnapshotKey(index, keys)
    if (nextKey == tab.historyKey) return
    tab.historyKey = nextKey
    tab.historyVersion++
    tab.history = mapOf("index" to index, "entries" to keys.map {
      mapOf("index" to it.index, "url" to it.url, "title" to it.title)
    })
  }

  fun jump(tab: NativeTab, index: Int, id: String? = null) {
    val view = tab.view ?: throw BrowserFailure("target-suspended")
    val list = view.copyBackForwardList()
    if (index !in 0 until list.size || index == list.currentIndex) throw BrowserFailure("not-actionable")
    val item = list.getItemAtIndex(index) ?: throw BrowserFailure("not-actionable")
    if (item.url == tab.bootstrap) throw BrowserFailure("not-actionable")
    tab.revival.reset()
    beginNavigation(tab, item.url, id)
    view.goBackOrForward(index - list.currentIndex)
  }

  /** The page's history, without the blank document every tab starts from. */
  fun reload(tab: NativeTab, id: String? = null) {
    tab.revival.reset()
    val missing = tab.navigation.failedUrl ?: tab.url.takeIf { tab.documentId == null }
    if (missing != null) load(tab, missing, id) else {
      beginNavigation(tab, tab.url, id)
      tab.view!!.reload()
    }
  }

  /** The person's pull or menu on the page they are looking at: the same native steps the manager's controls take. */
  fun asPerson(tab: NativeTab, step: () -> Unit): Boolean {
    if (tab.view == null || !foreground || tab.hostId == null || !tab.interactive) return false
    if (tabs[tab.id] !== tab || ledger.state(tab.id) != TabState.LIVE || tab.creating) return false
    if (tab.interactionOrigin.activeRemoteActions == 0) {
      tab.interactionOrigin.recordPersonTouch(SystemClock.uptimeMillis())
    }
    tab.restoreAnchor = null
    step()
    return true
  }

  fun changedGeometry(tab: NativeTab) {
    val browser = tab.view ?: return
    val keyboard = if (Build.VERSION.SDK_INT >= 30) browser.rootWindowInsets?.getInsets(WindowInsets.Type.ime())?.bottom ?: 0 else {
      val visible = android.graphics.Rect(); browser.getWindowVisibleDisplayFrame(visible)
      (browser.rootView.height - visible.bottom).coerceAtLeast(0)
    }
    val geometry = PageGeometry.native(browser.width, browser.height, browser.scale, keyboard)
    if (geometry == tab.geometry) return
    tab.geometry = geometry
    tab.geometryRevision++
    changed(tab, "geometry")
  }

  /**
   * WebView tells no page's background, so the page is asked as it first draws, once loaded, and
   * whenever it may have changed it (`PageColor.watch`).
   */
  private fun readColor(tab: NativeTab, browser: WebView) {
    val documentId = tab.documentId
    browser.evaluateJavascript(PageColor.script) { value ->
      if (tab.view !== browser || tab.documentId != documentId) return@evaluateJavascript
      val color = PageColor.of(value) ?: return@evaluateJavascript
      if (color == tab.pageColor) return@evaluateJavascript
      tab.pageColor = color
      changed(tab)
    }
  }

  private fun observeGeometry(tab: NativeTab) {
    if (tab.geometryPending || tab.documentId == null || !tab.document.isDone || tab.document.isCompletedExceptionally) return
    val browser = tab.view ?: return
    val document = tab.document
    val documentId = tab.documentId
    tab.geometryPending = true
    browser.postOnAnimation {
      if (tab.view !== browser || tab.document !== document || tab.documentId != documentId) { tab.geometryPending = false; return@postOnAnimation }
      browser.evaluateJavascript("(()=>{const v=visualViewport;return [v?v.width:innerWidth,v?v.height:innerHeight,v?v.scale:1,v?v.offsetLeft:0,v?v.offsetTop:0,scrollX,scrollY]})()") { value ->
        tab.geometryPending = false
        if (tab.view !== browser || tab.document !== document || tab.documentId != documentId) return@evaluateJavascript
        try {
          if (value.length > 1024) return@evaluateJavascript
          val array = org.json.JSONArray(value)
          if (array.length() != 7) return@evaluateJavascript
          val next = List(7) { array.getDouble(it) }
          if (next.any { !it.isFinite() || kotlin.math.abs(it) > 100000000 } || next[0] <= 0 || next[1] <= 0 || next[2] <= 0) return@evaluateJavascript
          if (next == tab.rendererGeometry) return@evaluateJavascript
          val moved = PageGeometry.renderer(next) != PageGeometry.renderer(tab.rendererGeometry)
          tab.rendererGeometry = next
          if (moved) { tab.geometryRevision++; changed(tab, "geometry") }
        } catch (_: Exception) { }
      }
    }
  }

  fun check(ref: TabRefRecord, document: Boolean = false, geometry: Boolean = false): NativeTab {
    gate.check(ref.epoch)
    val tab = tabs[ref.tabId] ?: throw BrowserFailure("target-closed")
    if (tab.creating) throw BrowserFailure("target-not-ready")
    if (ref.sessionId != tab.sessionId) throw BrowserFailure("forbidden")
    if (ref.generation != tab.generation) throw BrowserFailure("stale-document")
    if (document) {
      if (ledger.state(tab.id) != TabState.LIVE) throw BrowserFailure("target-suspended")
      if (!tab.document.isDone || tab.document.isCompletedExceptionally || tab.documentId == null) throw BrowserFailure("target-not-ready")
      val issued = ref as? DocumentRef ?: throw BrowserFailure("stale-document")
      NativeIntegers.parse(issued.encodedGeometryRevision)
      if (issued.documentId != tab.documentId) throw BrowserFailure("stale-document")
      if (geometry && issued.geometryRevision != tab.geometryRevision) throw BrowserFailure("stale-geometry")
    }
    return tab
  }

  fun retireDocument(tab: NativeTab) {
    onDocumentRetired?.invoke(tab)
    rendererWaits.filterValues { it.tab === tab }.keys.toList().forEach { rendererWaits.remove(it)?.ready?.completeExceptionally(BrowserFailure("stale-document")) }
    tab.document.completeExceptionally(BrowserFailure("stale-document"))
    tab.document = CompletableFuture()
    if (tab.pointerDown != 0L) {
      val now = SystemClock.uptimeMillis()
      val cancel = android.view.MotionEvent.obtain(tab.pointerDown, now, android.view.MotionEvent.ACTION_CANCEL, 0f, 0f, 0)
      try { tab.view?.dispatchTouchEvent(cancel) } finally { cancel.recycle(); tab.pointerDown = 0 }
    }
    tab.connection?.finishComposingText(); tab.connection = null; tab.editor = null; tab.compositionStart = null
    tab.contextId = UUID.randomUUID().toString()
    tab.rendererGeometry = emptyList(); tab.geometryPending = false
    tab.navigationVersion++
  }

  fun downloadStarted(tab: NativeTab) {
    if (tab.navigation.isPendingPreCommit) settleCancelledNavigation(tab)
  }

  fun discard(tabId: String) {
    val tab = tabs[tabId] ?: throw BrowserFailure("target-closed")
    destroyView(tab); ledger.discard(tabId); changed(tab)
  }

  fun applyFence(fullSuspend: Boolean, onRemoteFenceTab: (NativeTab) -> Unit = {}) {
    rendererWaits.values.forEach { it.ready.completeExceptionally(BrowserFailure("forbidden")) }; rendererWaits.clear()
    val exemptTabId = if (!fullSuspend) {
      tabs.values.firstOrNull { ledger.state(it.id) == TabState.LIVE && it.hostId != null && it.interactive }?.id
    } else null
    val plan = ledger.applyFence(exemptTabId)
    plan.exempted?.let { id ->
      tabs[id]?.let { tab ->
        tab.connection?.finishComposingText(); tab.connection = null; tab.inputSequences.clear()
        onRemoteFenceTab(tab)
      }
    }
    for (id in plan.suspended) {
      val tab = tabs[id] ?: continue
      tab.live = false; onSuspended?.invoke(tab)
      tab.connection?.finishComposingText(); tab.connection = null; tab.inputSequences.clear()
      tab.view?.let { browser ->
        tab.anchor = scrolled(browser)
        detachView(browser)
      }; tab.hostId = null
    }
    for (id in plan.discarded) {
      tabs[id]?.let(::destroyView)
    }
    releaseCoveredRootIfEmpty()
  }

  // Cover the whole window, including the address bar and tab pictures, without
  // detaching the WebView or changing the window's existing foreground drawable.
  fun protectGuestSnapshot(active: Boolean) {
    if (active) {
      privacyCover?.let { (it.parent as? ViewGroup)?.removeView(it) }
      privacyCover = null
    } else if (privacyCover == null && tabs.values.any { BrowserStartup.profiles?.guestActive(it.storeHandle) == true }) {
      val decor = liveActivity()?.window?.decorView as? ViewGroup ?: return
      privacyCover = View(decor.context).apply {
        setBackgroundColor(Color.BLACK)
        decor.addView(this, ViewGroup.LayoutParams(-1, -1))
      }
    }
  }

  fun foreground(active: Boolean) {
    foreground = active
    if (active) {
      tabs.values.filter { it.processGone && it.live && it.view != null }.forEach(::comeBack)
      schedulePictures()
    } else releaseCoveredRootIfEmpty()
  }

  fun trim(critical: Boolean) {
    ledger.retainedIds().forEach(::discard)
    if (critical) tabs.values.filter { ledger.state(it.id) == TabState.LIVE && it.hostId == null }.map { it.id }.forEach(::discard)
    tabs.values.filter { ledger.state(it.id) != TabState.LIVE }.forEach { it.lastPicture = null }
  }

  fun picture(view: PhoneBrowserPicture, attached: Boolean) {
    if (attached) { pictures.add(view); tabs[view.tabId]?.lastPicture?.let(view::present) } else pictures.remove(view)
    schedulePictures()
  }

  private fun schedulePictures() {
    if (pictureScheduled || !foreground || pictures.none { picture -> tabs[picture.tabId]?.let { it.live && it.document.isDone && !it.document.isCompletedExceptionally } == true }) return
    pictureScheduled = true
    main.postDelayed({
      pictureScheduled = false
      if (!foreground) return@postDelayed
      pictures.toList().forEach { picture ->
        val tab = tabs[picture.tabId]
        val browser = tab?.view
        if (tab != null && browser != null && ledger.state(tab.id) == TabState.LIVE && tab.document.isDone && picture.width > 0 && picture.height > 0 && browser.width > 0 && browser.height > 0) {
          val bitmap = Bitmap.createBitmap(picture.width, picture.height, Bitmap.Config.ARGB_8888)
          val canvas = Canvas(bitmap)
          canvas.scale(picture.width.toFloat() / browser.width, picture.height.toFloat() / browser.height)
          browser.drawShown(canvas)
          tab.lastPicture = bitmap
          picture.present(bitmap)

        }
      }
      schedulePictures()
    }, 125)
  }

  fun destroy(epoch: Int, tabId: String) = ui(epoch) { destroyNow(tabId) }

  fun destroyNow(tabId: String): CompletableFuture<*>? {
    val removed = tabs.remove(tabId)
    removed?.let { destroyView(it) }
    ledger.destroy(tabId)
    pictures.filter { it.tabId == tabId }.forEach { it.clear() }
    return removed?.let { onTabRemoved?.invoke(it) }
  }

  private fun destroyView(tab: NativeTab) {
    resetProgress(tab)
    tab.processGone = false
    tab.live = false
    tab.url = tab.navigation.pending ?: tab.url
    tab.navigation.stop()
    tab.loading = false
    tab.progress = null
    tab.history = null
    tab.historyKey = null
    tab.historyVersion++
    tab.lastEmittedHistoryVersion = -1
    tab.lastBroadcastFingerprint = null
    tab.lastPicture = null
    tab.canGoBack = false
    tab.canGoForward = false
    tab.interactionOrigin.reset()
    onViewDestroyed?.invoke(tab)
    tab.targetPath = null
    tab.connection?.finishComposingText(); tab.connection = null; tab.editor = null; tab.compositionStart = null
    tab.inputSequences.clear()
    rendererWaits.filterValues { it.tab === tab }.keys.toList().forEach { rendererWaits.remove(it)?.ready?.completeExceptionally(BrowserFailure("target-closed")) }
    tab.document.completeExceptionally(BrowserFailure("target-closed"))
    val listener = tab.globalLayoutListener
    tab.globalLayoutListener = null
    val browser = tab.view
    tab.view = null
    if (browser != null) {
      if (listener != null && browser.viewTreeObserver.isAlive) {
        browser.viewTreeObserver.removeOnGlobalLayoutListener(listener)
      }
      tab.savedState = if (tabs[tab.id] === tab) Bundle().takeIf { browser.saveState(it) != null } else null
      browser.stopLoading()
      browser.webChromeClient = null
      browser.webViewClient = WebViewClient()
      browser.setDownloadListener(null)
      browser.setOnScrollChangeListener(null)
      browser.setOnCreateContextMenuListener(null)
      if (tab.ackBridge.isNotEmpty()) runCatching { WebViewCompat.removeWebMessageListener(browser, tab.ackBridge) }
      detachView(browser)
      browser.destroy()
    }
    tab.documentId = null
    tab.hostId = null
  }

  private fun detachView(browser: WebView) {
    val parent = browser.parent as? ViewGroup
    // Android hands the focus of a view that is removed to the first field it finds, which may be the app's own.
    browser.clearFocus()
    // A leaving native-stack screen holds each of its views in a transition, which would keep the page's parent.
    parent?.endViewTransition(browser)
    parent?.removeView(browser)
    val holder = covered
    if (holder != null && parent?.parent === holder) {
      holder.removeView(parent)
      releaseCoveredRootIfEmpty()
    }
    unbindContext(browser)
  }

  fun close() {
    protectGuestSnapshot(true)
    foreground = false
    hostRegistry.clear()
    pictures.clear()
    tabs.values.forEach(::destroyView)
    tabs.clear()
    covered?.let(::releaseCoveredRoot)
    covered = null
  }

  companion object { var current: PhoneBrowserPool? = null }
}

class PhoneBrowserPicture(context: Context, appContext: AppContext) : ExpoView(context, appContext) {
  var tabId = ""
  private var bitmap: Bitmap? = null
  private val paint = Paint(Paint.FILTER_BITMAP_FLAG)
  init { setWillNotDraw(false) }
  override fun onAttachedToWindow() { super.onAttachedToWindow(); PhoneBrowserPool.current?.picture(this, true) }
  override fun onDetachedFromWindow() { PhoneBrowserPool.current?.picture(this, false); bitmap = null; super.onDetachedFromWindow() }
  internal fun present(next: Bitmap) { bitmap = next; invalidate() }
  internal fun clear() { bitmap = null; invalidate() }
  override fun onDraw(canvas: Canvas) { super.onDraw(canvas); bitmap?.let { canvas.drawBitmap(it, null, android.graphics.Rect(0, 0, width, height), paint) } }
}
