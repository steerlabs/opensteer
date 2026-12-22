package com.opensteer.phonebrowser

import android.app.Activity
import android.app.Application
import android.content.ComponentCallbacks2
import android.content.Context
import android.content.res.Configuration
import android.os.Bundle
import android.os.Looper
import android.os.Message
import android.os.SystemClock
import android.webkit.WebView
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleOwner
import com.opensteer.phoneconnection.PhoneBrowserEndpoint
import com.opensteer.phoneconnection.PhoneConnectionRuntime
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import java.util.UUID
import java.util.concurrent.CompletableFuture
import java.util.concurrent.Executors

internal class PhoneBrowserRuntime(
  private val context: Context,
  private val activity: () -> Activity?,
  val gate: EpochGate,
  private val emit: (Map<String, Any?>) -> Unit
) : ComponentCallbacks2 {
  val pool = PhoneBrowserPool(context, activity, gate) { name, fields -> publish(fields + mapOf("type" to name)) }
  val files = SessionFiles(context)
  val cdp = CdpOwner(pool, ::publish)
  val chrome = BrowserChrome(pool, activity, files, ::publish, ::popup)
  val downloads = BrowserDownloads(context, pool, activity, ::publish)
  val input = ViewerInput(pool, ::publish) { tab -> if (chrome.hasDialog(tab)) throw BrowserFailure("dialog-open") }
  val capture = BrowserCapture(pool) { tab -> chrome.hasDialog(tab) || chrome.hasChooser(tab) || input.sensitive(tab) }
  private val popupWorker = Executors.newSingleThreadExecutor()
  private val runtimeId = UUID.randomUUID().toString()
  @Volatile private var deploymentId: String? = null
  @Volatile private var runnerId: String? = null
  val lifecycle = PhoneLifecycle(initialLifecyclePhase(activity()))
  private val pendingFence = PendingFenceTracker()
  @Volatile var foreground = lifecycle.current().phase == PhoneLifecyclePhase.ACTIVE
  @Volatile private var initialized = false
  @Volatile private var trackedActivity: Activity? = activity()
  private var lifecycleUnsubscribe: (() -> Unit)? = null
  private val activityCallbacks = object : Application.ActivityLifecycleCallbacks {
    private fun matchesHost(candidate: Activity): Boolean {
      val host = activity()
      return (host != null && candidate === host) || (host == null && candidate === trackedActivity)
    }
    override fun onActivityCreated(a: Activity, savedInstanceState: Bundle?) {}
    override fun onActivityStarted(a: Activity) {}
    override fun onActivityResumed(a: Activity) {
      val host = activity()
      if (host == null || a === host) {
        trackedActivity = a
        onActivityResumed()
      }
    }
    override fun onActivityPaused(a: Activity) {
      if (matchesHost(a)) onActivityPaused()
    }
    override fun onActivityStopped(a: Activity) {
      if (matchesHost(a)) onActivityStopped()
    }
    override fun onActivitySaveInstanceState(a: Activity, outState: Bundle) {}
    override fun onActivityDestroyed(a: Activity) {
      if (trackedActivity === a) trackedActivity = null
      pool.releaseActivity(a)
    }
  }
  private var bindingEpoch = -1
  private val probe = QualificationProbe(context, pool, cdp)
  private var abilities = BrowserQualification(false, false, false, false)
  private val generations = mutableMapOf<String, Int>()
  private val connection = PhoneConnectionRuntime.get(context)
  @Volatile private var qualified: Map<String, Any?> = mapOf("platform" to "android", "runtimeId" to runtimeId,
    "storageInstanceId" to (BrowserStartup.profiles?.manifest?.storageInstanceId ?: ""), "epoch" to gate.epoch,
    "browser" to false, "sharedControl" to false, "agentActions" to false, "cdpBoundary" to false, "fileStaging" to false)
  private val services = PhoneBrowserServices(gate, connection::browser,
    { handle -> profiles().manifest.byHandle(handle).binding.fields() },
    { artifact -> foreground && artifact.isCurrent() })
  val media = BrowserMedia(pool, capture) { services.mediaUplink() }
  private val endpoint = object : PhoneBrowserEndpoint {
    override fun qualification(deploymentId: String, runnerId: String): JsonObject = nativeJson(
      if (this@PhoneBrowserRuntime.deploymentId == deploymentId && this@PhoneBrowserRuntime.runnerId == runnerId) qualified
      else qualified + mapOf("browser" to false, "sharedControl" to false, "cdpBoundary" to false, "fileStaging" to false)
    ) as JsonObject
    override fun fence(epoch: Int, reason: String): Boolean = adoptFence(epoch, reason)
    override fun detachAgent(epoch: Int, attachmentId: String) { cdp.revoke(attachmentId) }
    override fun eraseDeployment(deploymentId: String, runnerId: String, epoch: Int): CompletableFuture<JsonArray> = CompletableFuture.supplyAsync({
      gate.check(epoch)
      val entries = pool.ui(epoch) { profiles().manifest.all().filter { it.binding.deploymentId == deploymentId } }
      for (entry in entries) pool.await(pool.ui(epoch) { profiles().erase(entry.binding, entry.deletionId ?: UUID.randomUUID().toString(), ::closeProfile) })
      files.close()
      pool.ui(epoch) {
        downloads.bind(deploymentId); downloads.erase()
        profiles().manifest.requireGuestsErased(deploymentId)
        nativeJson(profiles().list(deploymentId, runnerId)) as JsonArray
      }
    }, popupWorker)
  }
  fun install(): CompletableFuture<PhoneConnectionRuntime> {
    gate.adopt(connection.epoch())
    PhoneBrowserNative.authority = services
    PhoneBrowserNative.sink = services
    return connection.registerBrowser(endpoint)
  }

  init {
    cdp.dialogOpened = chrome::protocolDialog
    cdp.dialogClosed = chrome::protocolClosed
    cdp.dialogCancelled = chrome::cancelProtocol
    PhoneBrowserNative.fence = ::fence
    PhoneBrowserNative.currentEpoch = { gate.epoch }
    PhoneBrowserNative.qualificationEvidence = ::qualificationEvidence
    PhoneBrowserNative.shareDownload = downloads::share
    PhoneBrowserPool.current = pool
    context.registerComponentCallbacks(this)
    (context.applicationContext as? Application)?.registerActivityLifecycleCallbacks(activityCallbacks)
    lifecycleUnsubscribe = lifecycle.subscribe { state -> handleLifecycle(state) }
    pool.foreground(foreground)
    pool.onConstruct = { tab, view -> chrome.install(tab, view); downloads.install(tab, view) }
    pool.onSuspended = { tab -> chrome.suspend(tab); cdp.retire(tab); input.retire(tab) }
    pool.onDocumentRetired = { tab -> chrome.retire(tab) }
    pool.onTabRemoved = { tab ->
      generations.remove(tab.id)
      media.removed(tab)
      downloads.retire(tab)
      val profiles = BrowserStartup.profiles
      if (profiles != null && profiles.guestActive(tab.storeHandle) &&
        pool.tabs.values.none { it.storeHandle == tab.storeHandle }) {
        profiles.endGuest(tab.storeHandle, ::closeProfile)
      } else null
    }
    pool.onChanged = media::changed
    pool.onViewDestroyed = { tab -> chrome.retire(tab); cdp.retire(tab); input.retire(tab) }
    pool.onEditingContextChanged = { tab -> input.changed(tab) }
    pool.blankCommitted = { tab, attempt ->
      val epoch = gate.epoch
      // Only the mapping needs this connection. The tab goes on to its address either way.
      popupWorker.execute {
        // Mapping is only allowed on our own bootstrap page. An unavailable debugger
        // must never close the person's tab or turn a navigation into an allocation error.
        runCatching {
          pool.ui(epoch) {
            if (!foreground || pool.tabs[tab.id] !== tab || tab.navigation.attempt != attempt ||
              tab.initialDestination == null) throw BrowserFailure("stale-document")
          }
          cdp.mapBlank(tab)
        }
        pool.main.post {
          if (pool.tabs[tab.id] !== tab || tab.navigation.attempt != attempt) return@post
          val target = tab.initialDestination ?: return@post
          tab.initialDestination = null
          if (target != "about:blank") pool.load(tab, target, tab.initialId)
          else pool.changed(tab)
        }
      }
    }
  }

  private fun publish(event: Map<String, Any?>) {
    val tab = (event["tabId"] as? String)?.let { pool.tabs[it] }
    if (tab != null && (tab.creating || !tab.published) && event["type"] != "popup") {
      tab.pendingEvents[event["type"] as String] = event
    } else emit(event)
  }
  fun publishReady(tabId: String) {
    val tab = pool.tabs[tabId] ?: return
    tab.published = true
    val events = tab.pendingEvents.values.sortedBy { ((it["metadata"] as? Map<*, *>)?.get("revision") as? Number)?.toLong() ?: Long.MAX_VALUE }
    tab.pendingEvents.clear()
    events.filter { it["epoch"] == gate.epoch }.forEach(emit)
  }
  /**
   * Starts the browser for the person's own pages. Only the part of the self-test that needs WebView's
   * debugger comes first: the debugger covers the whole process, so no page of theirs may be open.
   */
  fun initialize(input: InitializeRecord): Map<String, Any?> {
    return synchronized(this) {
      gate.check(input.epoch)
      if (input.deploymentId.isBlank() || input.runnerId.isBlank()) throw BrowserFailure("forbidden")
      if (deploymentId != null && (deploymentId != input.deploymentId || runnerId != input.runnerId)) {
        val oldEntries = BrowserStartup.profiles?.manifest?.all()?.filter { it.binding.deploymentId == deploymentId } ?: emptyList()
        if (input.epoch <= bindingEpoch || pool.tabs.isNotEmpty() || oldEntries.any { it.deletionId == null }) throw BrowserFailure("forbidden")
      }
      bindingEpoch = input.epoch
      deploymentId = input.deploymentId; runnerId = input.runnerId
      if (BrowserStartup.profiles != null) downloads.bind(input.deploymentId)
      val profiles = BrowserStartup.profiles
      if (!initialized && profiles != null && foreground) {
        probe.run(profiles, input.deploymentId, input.runnerId)
        probe.receipts["debugger shutdown"] = try { cdp.awaitDisabled(); true } catch (_: Exception) { false }
        gate.check(input.epoch)
        initialized = true
      }
      report()
    }
  }
  /** Proves the rest behind the person's pages, and only then lets the Home and its agents in. */
  fun qualify(input: InitializeRecord): Map<String, Any?> {
    val result = synchronized(this) {
      requireReady(input.epoch)
      if (deploymentId != input.deploymentId || runnerId != input.runnerId) throw BrowserFailure("forbidden")
      if (!abilities.sharedControl) {
        probe.runNative(profiles(), input.deploymentId, input.runnerId)
        gate.check(input.epoch)
        abilities = BrowserQualification.from(probe.receipts, BrowserDebugging.release, probe.receipts["debugger shutdown"] == true)
        cdp.qualified = abilities.cdpBoundary
      }
      report()
    }
    if (result["browser"] == true && result["sharedControl"] == true) {
      connection.onBrowserQualified()
    }
    return result
  }
  private fun report(): Map<String, Any?> {
    val usable = BrowserStartup.reason == null && foreground
    return mapOf("platform" to "android", "runtimeId" to runtimeId, "storageInstanceId" to (BrowserStartup.profiles?.manifest?.storageInstanceId ?: ""),
      "epoch" to gate.epoch, "browser" to (usable && abilities.browser), "sharedControl" to (usable && abilities.sharedControl), "agentActions" to false,
      "cdpBoundary" to cdp.qualified, "fileStaging" to abilities.fileStaging).also { qualified = it }
  }
  fun qualificationEvidence(): Map<String, Any?> = mapOf("providerVersion" to BrowserStartup.providerVersion, "reason" to BrowserStartup.reason, "commands" to probe.receipts.toMap(), "release" to BrowserDebugging.release)
  fun attachAgent(input: AgentRecord) {
    requireReady(input.epoch)
    if (input.backend != "cdp") throw BrowserFailure("unsupported-operation")
    val grant = services.requireCdp(input.epoch, input.channelId, input.actorToken, input.attachmentId)
    if (grant.sessionId != input.sessionId || grant.attachmentId != input.attachmentId) throw BrowserFailure("forbidden")
  }
  fun detachAgent(input: DetachAgentRecord): CompletableFuture<Unit> {
    gate.check(input.epoch)
    connection.browser().detachAgent(input.epoch, input.attachmentId)
    return cdp.release(input.epoch, input.attachmentId)
  }
  fun requireReady(epoch: Int) {
    gate.check(epoch)
    if (!initialized || BrowserStartup.reason != null) throw BrowserFailure("browser-unavailable")
    if (!foreground) throw BrowserFailure("foreground-required")
  }
  private fun profiles(): NativeProfiles = BrowserStartup.profiles ?: throw BrowserFailure("browser-unavailable")
  fun ensure(input: ProfileRecord): String {
    val deadline = RequestDeadline.current()
    requireReady(input.epoch)
    val binding = input.binding.binding()
    PhoneBrowserNative.authority?.requireAllocation(input.epoch, input.allocationPermit, null, null, binding.fields(), input.initialized) ?: throw BrowserFailure("forbidden")
    if (binding.deploymentId != deploymentId || binding.runnerId != runnerId) throw BrowserFailure("forbidden")
    val entry = pool.await(pool.ui(input.epoch) { profiles().ensure(binding, input.initialized, false, gate, input.epoch) { gate.check(input.epoch); RequestDeadline.check(deadline) } })
    gate.check(input.epoch)
    return entry.handle
  }
  fun list(input: DeploymentRecord): List<Map<String, Any?>> = pool.ui(input.epoch) {
    if (input.deploymentId != deploymentId) throw BrowserFailure("forbidden")
    profiles().list(input.deploymentId, runnerId ?: throw BrowserFailure("forbidden"))
  }
  fun erase(input: ProfileRecord): String {
    gate.check(input.epoch)
    val binding = input.binding.binding()
    if (binding.deploymentId != deploymentId || binding.runnerId != runnerId) throw BrowserFailure("forbidden")
    try { UUID.fromString(input.deletionId) } catch (_: Exception) { throw BrowserFailure("forbidden") }
    val response = pool.await(pool.ui(input.epoch) { profiles().erase(binding, input.deletionId, ::closeProfile) })
    gate.check(input.epoch)
    return response.getValue("state")
  }
  fun eraseDeployment(input: DeploymentRecord): List<Map<String, Any?>> {
    gate.check(input.epoch)
    if (input.deploymentId != deploymentId) throw BrowserFailure("forbidden")
    val entries = pool.ui(input.epoch) {
      chrome.fence(fullSuspend = true, cancelPersonChooser = true)
      profiles().manifest.all().filter { it.binding.deploymentId == input.deploymentId }
    }
    for (entry in entries) pool.await(pool.ui(input.epoch) { profiles().erase(entry.binding, entry.deletionId ?: UUID.randomUUID().toString(), ::closeProfile) })
    files.close()
    downloads.erase()
    return list(input)
  }
  private fun closeProfile(name: String) { pool.tabs.values.filter { it.profileName == name }.map { it.id }.forEach { id -> pool.destroyNow(id) } }
  fun create(input: CreateTabRecord, local: Boolean = false): Map<String, Any?> {
    val deadline = RequestDeadline.current()
    requireReady(input.epoch)
    if (input.state !in setOf("live", "retained") || input.sessionId.isBlank() || input.tabId.isBlank()) throw BrowserFailure("forbidden")
    if (input.viewport.width !in 1..8192 || input.viewport.height !in 1..8192) throw BrowserFailure("invalid-viewport")
    input.url?.takeUnless { it == "about:blank" }?.let(::validateBrowserUrl)
    var ensuredProfile: ProfileEntry? = null
    if (local) {
      if (deploymentId != input.deploymentId || runnerId != input.runnerId || !input.sessionId.startsWith("local-") ||
        input.restoreFrom != null || input.storeHandle != null || input.state != "retained") throw BrowserFailure("forbidden")
      input.binding?.binding()?.let { binding ->
        if (binding.deploymentId != deploymentId || binding.runnerId != runnerId) throw BrowserFailure("forbidden")
        ensuredProfile = pool.await(pool.ui(input.epoch) {
          profiles().ensure(binding, true, false, gate, input.epoch) { gate.check(input.epoch); RequestDeadline.check(deadline) }
        })
        input.storeHandle = ensuredProfile!!.handle
      }
    } else {
      val binding = input.storeHandle?.let { pool.ui(input.epoch) { profiles().manifest.byHandle(it).binding.fields() } }
      PhoneBrowserNative.authority?.requireAllocation(input.epoch, input.allocationPermit, input.sessionId, input.storeHandle, binding,
        guestSurfaceId = if (input.restoreFrom != null && input.storeHandle == null) input.tabId else null) ?: throw BrowserFailure("forbidden")
    }
    input.restoreFrom?.let { restore ->
      return pool.ui(input.epoch) {
        flushPendingFence()
        val tab = pool.tabs[input.tabId] ?: throw BrowserFailure("target-closed")
        val profile = profiles().serving(tab.storeHandle)
        if (profile.binding.deploymentId != deploymentId || profile.binding.runnerId != runnerId) throw BrowserFailure("forbidden")
        val currentState = pool.ledger.state(tab.id)
        val guestOwner = profiles().guestOwner(tab.storeHandle)
        if (profile.guest && guestOwner?.startsWith("local-") != true) throw BrowserFailure("forbidden")
        RetainedTabAdoption.require(input.epoch, tab.allocationEpoch, currentState, tab.sessionId, tab.generation,
          restore.sessionId, restore.generation, tab.storeHandle, input.storeHandle, guestOwner,
          adoptLive = input.adoptLive, localGuestViewer = profile.guest)
        if (currentState == TabState.LIVE && !tab.sessionId.startsWith("local-")) {
          pool.parkLiveForAdoption(tab)
        }
        // Only the tab is lent. Keep the Guest store owned by the phone's local session.
        tab.sessionId = input.sessionId; tab.allocationEpoch = input.epoch
        tab.generation = (generations[tab.id] ?: tab.generation) + 1; generations[tab.id] = tab.generation
        tab.lastEmittedHistoryVersion = -1; tab.lastBroadcastFingerprint = null
        tab.pendingEvents.clear(); tab.published = false
        pool.metadata(tab)
      }
    }
    val profile = ensuredProfile ?: if (input.storeHandle != null) null else {
      pool.await(pool.ui(input.epoch) { profiles().guest(deploymentId!!, runnerId!!, input.sessionId, gate, input.epoch) { gate.check(input.epoch); RequestDeadline.check(deadline) } })
    }
    try {
      return pool.ui(input.epoch) {
        flushPendingFence()
        requireReady(input.epoch)
        val activeProfile = profiles().serving(profile?.handle ?: input.storeHandle!!)
        if (activeProfile.binding.deploymentId != deploymentId || activeProfile.binding.runnerId != runnerId) throw BrowserFailure("forbidden")
        if (activeProfile.guest) profiles().claimGuest(activeProfile.handle, input.sessionId)
        val density = context.resources.displayMetrics.density
        val tab = pool.create(input.epoch, input.tabId, activeProfile.name, (input.viewport.width * density).toInt(),
          (input.viewport.height * density).toInt(), input.url, input.sessionId, activeProfile.handle,
          retained = input.state == "retained", navigationId = input.navigationId, mapBlank = !local && cdp.qualified,
          profileValidated = true)
        tab.generation = (generations[tab.id] ?: 0) + 1
        generations[tab.id] = tab.generation
        tab.creating = false
        tab.pendingEvents.clear()
        pool.metadata(tab)
      }
    } catch (error: Throwable) {
      if (profile?.guest == true) RequestDeadline.cleanup { pool.ui(gate.epoch) {
        if (profiles().guestActive(profile.handle) && pool.tabs.values.none { it.storeHandle == profile.handle })
          profiles().endGuest(profile.handle, ::closeProfile)
      } }
      throw error
    }
  }
  fun destroy(input: TabRef) {
    val cleanup = pool.ui(input.epoch) {
      val tab = pool.check(input)
      pool.destroyNow(tab.id)
    }
    // Cookie removal completes on the UI thread. Only the module worker waits for it.
    if (cleanup != null) pool.await(cleanup)
  }
  fun suspend(input: SuspendRecord) {
    requireReady(input.epoch)
    pool.ui(input.epoch) { flushPendingFence(); pool.check(input) }
    when (input.state) {
      "retained" -> if (pool.ui(input.epoch) { pool.ledger.state(input.tabId) } == TabState.LIVE) pool.retain(input.epoch, input.tabId)
      "discarded" -> pool.ui(input.epoch) { pool.discard(input.tabId) }
      else -> throw BrowserFailure("unsupported-operation")
    }
  }
  fun resume(input: TabRef): Map<String, Any?> {
    requireReady(input.epoch)
    pool.ui(input.epoch) { flushPendingFence(); val tab = pool.check(input); profiles().serving(tab.storeHandle) }
    pool.resume(input.epoch, input.tabId)
    return pool.ui(input.epoch) { pool.metadata(pool.tabs.getValue(input.tabId)) }
  }
  fun mount(input: MountRecord): Map<String, Any?> {
    requireReady(input.epoch)
    pool.ui(input.epoch) { flushPendingFence(); val tab = pool.check(input); profiles().serving(tab.storeHandle); if (input.presentationGeneration < 0) throw BrowserFailure("stale-presentation") }
    pool.mount(input.epoch, input.tabId, input.hostId, input.presentationGeneration)
    return pool.ui(input.epoch) { val tab = pool.check(input); tab.interactive = input.interactive; tab.view?.isEnabled = input.interactive; pool.changed(tab); pool.metadata(tab) }
  }
  fun unmount(input: UnmountRecord) {
    pool.ui(input.epoch) {
      flushPendingFence()
      val tab = pool.check(input)
      if (input.presentationGeneration < tab.presentationGeneration) throw BrowserFailure("stale-presentation")
      tab.presentationGeneration = input.presentationGeneration
    }
    pool.park(input.epoch, input.tabId)
  }
  fun resize(input: ResizeRecord): Map<String, Any?> {
    requireReady(input.epoch)
    if (input.width !in 1..8192 || input.height !in 1..8192) throw BrowserFailure("invalid-viewport")
    pool.ui(input.epoch) { pool.check(input, true, true) }
    pool.resize(input.epoch, input.tabId, (input.width * context.resources.displayMetrics.density).toInt(), (input.height * context.resources.displayMetrics.density).toInt()) { pool.check(input, true, true) }
    return pool.ui(input.epoch) { pool.metadata(pool.tabs.getValue(input.tabId)) }
  }
  fun navigate(input: NavigateRecord) {
    requireReady(input.epoch)
    pool.ui(input.epoch) {
      val execute: () -> Unit = {
        val tab = pool.check(input)
        if (input.channelId != null && input.documentId != tab.documentId.orEmpty()) throw BrowserFailure("stale-document")
        val browser = pool.live(tab.id).view!!
        val nowMs = SystemClock.uptimeMillis()
        if (input.channelId != null) {
          tab.interactionOrigin.recordRemoteInteraction(nowMs)
        } else if (tab.interactionOrigin.activeRemoteActions == 0) {
          tab.interactionOrigin.recordPersonTouch(nowMs)
        }
        tab.initialDestination = null
        tab.restoreAnchor = null
        when (input.kind) {
          "go" -> pool.load(tab, BrowserUrlPolicy.validateNavigationTarget(input.url ?: throw BrowserFailure("invalid-url")), input.navigationId)
          "back" -> if (tab.canGoBack) pool.jump(tab, browser.copyBackForwardList().currentIndex - 1, input.navigationId)
          "forward" -> if (tab.canGoForward) pool.jump(tab, browser.copyBackForwardList().currentIndex + 1, input.navigationId)
          "goToHistory" -> pool.jump(tab, input.historyIndex, input.navigationId)
          "reload" -> { if (input.ignoreCache) browser.clearCache(false); pool.reload(tab, input.navigationId) }
          "stop" -> pool.stopLoading(tab)
          else -> throw BrowserFailure("unsupported-operation")
        }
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
  private fun popup(opener: NativeTab, message: Message, userGesture: Boolean): Boolean {
    if (!foreground || pool.ledger.state(opener.id) != TabState.LIVE) return false
    val person = userGesture && opener.interactionOrigin.isPersonOwned(
      mountedInteractive = opener.hostId != null && opener.interactive, nowMs = SystemClock.uptimeMillis())
    val childId = "bsf_" + UUID.randomUUID().toString()
    val child = try { pool.popup(gate.epoch, childId, opener, message) } catch (_: Exception) { return false }
    // WebViewTransport has no request URL. For tapped links, expose the hit-tested
    // destination until the first main-frame callback supplies the actual URL.
    if (person) {
      val hit = opener.view?.hitTestResult
      if (hit?.type == WebView.HitTestResult.SRC_ANCHOR_TYPE || hit?.type == WebView.HitTestResult.SRC_IMAGE_ANCHOR_TYPE) {
        hit.extra?.let { url -> runCatching { BrowserUrlPolicy.validateHttpUrl(url) }.getOrNull() }
          ?.let { url -> pool.beginNavigation(child, url) }
      }
    }
    child.creating = false
    child.published = true
    child.pendingEvents.clear()
    emit(pool.ref(child) + mapOf("type" to "popup", "openerId" to opener.id, "openerTabId" to opener.id,
      "isPersonOwned" to person, "metadata" to pool.metadata(child)))
    return true
  }
  fun currentEpoch(): Int {
    val epoch = connection.epoch()
    runCatching { gate.adopt(epoch) }
    return gate.epoch
  }
  fun currentLifecycle(): PhoneLifecycleState = lifecycle.current()
  fun onActivityResumed() { lifecycle.transition(PhoneLifecyclePhase.ACTIVE) }
  fun onActivityPaused() { lifecycle.transition(PhoneLifecyclePhase.INTERRUPTED) }
  fun onActivityStopped() { lifecycle.transition(PhoneLifecyclePhase.BACKGROUND) }
  private fun handleLifecycle(state: PhoneLifecycleState) {
    if (Looper.myLooper() == Looper.getMainLooper()) pool.protectGuestSnapshot(state.phase == PhoneLifecyclePhase.ACTIVE)
    else pool.main.post { pool.protectGuestSnapshot(lifecycle.current().phase == PhoneLifecyclePhase.ACTIVE) }
    when (state.phase) {
      PhoneLifecyclePhase.ACTIVE -> {
        foreground = true
        val arm = Runnable {
          flushPendingFence()
          pool.foreground(true)
          downloads.foreground(true)
          // Defer cookie flush off the synchronous onResume frame so foreground return stays frame-1.
          pool.main.post { BrowserStartup.profiles?.flush() }
        }
        if (Looper.myLooper() == Looper.getMainLooper()) arm.run() else pool.main.post(arm)
      }
      PhoneLifecyclePhase.INTERRUPTED -> {
        foreground = false
        fence("interrupted")
      }
      PhoneLifecyclePhase.BACKGROUND -> {
        foreground = false
        fence("background")
      }
    }
    emit(mapOf("type" to "lifecycle", "phase" to state.phase.wire, "seq" to state.seq))
  }
  fun fence(reason: String): Int {
    return connection.fence(reason)
  }
  private fun adoptFence(epoch: Int, reason: String): Boolean {
    gate.adopt(epoch)
    val fullSuspend = BrowserFenceDisposition.requiresFullSuspend(reason)
    val cancelPersonChooser = BrowserFenceDisposition.cancelsPersonChooser(reason)
    pendingFence.record(epoch, reason, fullSuspend, cancelPersonChooser)
    if (Looper.myLooper() == Looper.getMainLooper()) flushPendingFence()
    else pool.main.post { flushPendingFence() }
    return fullSuspend
  }
  private fun flushPendingFence() {
    val pending = pendingFence.takePending() ?: return
    BrowserDebugging.set(false)
    media.fence(); chrome.fence(pending.fullSuspend, cancelPersonChooser = pending.cancelPersonChooser); cdp.stop(); downloads.stop()
    pool.tabs.values.filter { !it.sessionId.startsWith("local-") && (it.creating || !it.published) }.map { it.id }.forEach(pool::destroyNow)
    pool.applyFence(fullSuspend = pending.fullSuspend) { tab ->
      cdp.retire(tab); input.retire(tab)
    }
    if (pending.fullSuspend || !foreground) {
      pool.foreground(false)
    } else if (foreground) {
      pool.foreground(true); downloads.foreground(true)
    }
  }
  fun stop() { foreground = false; media.close(); chrome.stop(); cdp.stop(); downloads.stop() }
  fun setForeground(input: ForegroundRecord): CompletableFuture<Unit> {
    pool.ui(input.epoch) {
      flushPendingFence()
      // Activity lifecycle owns foreground state.
      // Never allow a stale JS setForeground(false) to override an ACTIVE Activity.
      if (!input.active && lifecycle.current().phase == PhoneLifecyclePhase.ACTIVE) return@ui
      foreground = input.active
      if (input.active) {
        pool.foreground(true); downloads.foreground(true)
        BrowserStartup.profiles?.flush()
      } else {
        media.fence(); chrome.fence(fullSuspend = lifecycle.current().phase == PhoneLifecyclePhase.BACKGROUND, cancelPersonChooser = false)
        cdp.stop(); downloads.stop()
        if (lifecycle.current().phase == PhoneLifecyclePhase.BACKGROUND) pool.foreground(false)
      }
    }
    return if (!input.active && lifecycle.current().phase != PhoneLifecyclePhase.ACTIVE && cdp.qualified) cdp.whenDisabled() else CompletableFuture.completedFuture(Unit)
  }
  fun inactive() {
    onActivityPaused()
  }
  override fun onTrimMemory(level: Int) {
    if (level == ComponentCallbacks2.TRIM_MEMORY_UI_HIDDEN) return
    pool.main.post {
      val critical = level >= ComponentCallbacks2.TRIM_MEMORY_RUNNING_CRITICAL && level < ComponentCallbacks2.TRIM_MEMORY_UI_HIDDEN || level >= ComponentCallbacks2.TRIM_MEMORY_MODERATE
      pool.trim(critical)
      emit(mapOf("type" to "memoryPressure", "epoch" to gate.epoch, "level" to if (critical) "critical" else "warning"))
    }
  }
  override fun onLowMemory() = onTrimMemory(ComponentCallbacks2.TRIM_MEMORY_COMPLETE)
  override fun onConfigurationChanged(configuration: Configuration) { pool.tabs.values.forEach(pool::changedGeometry) }
  fun close() {
    lifecycleUnsubscribe?.invoke(); lifecycleUnsubscribe = null
    (context.applicationContext as? Application)?.unregisterActivityLifecycleCallbacks(activityCallbacks)
    connection.unregisterBrowser(endpoint)
    stop(); pool.tabs.keys.toList().forEach(pool::destroyNow); generations.clear(); cdp.close(); capture.close(); files.close(); downloads.close(); popupWorker.shutdownNow(); pool.close()
    context.unregisterComponentCallbacks(this)
    if (PhoneBrowserPool.current === pool) {
      PhoneBrowserPool.current = null
      PhoneBrowserNative.fence = null; PhoneBrowserNative.currentEpoch = null; PhoneBrowserNative.qualificationEvidence = null
      PhoneBrowserNative.authority = null; PhoneBrowserNative.sink = null
      PhoneBrowserNative.shareDownload = null
    }
  }
  companion object {
    private fun initialLifecyclePhase(activity: Activity?): PhoneLifecyclePhase {
      val state = (activity as? LifecycleOwner)?.lifecycle?.currentState ?: return PhoneLifecyclePhase.BACKGROUND
      return when {
        state.isAtLeast(Lifecycle.State.RESUMED) -> PhoneLifecyclePhase.ACTIVE
        state.isAtLeast(Lifecycle.State.STARTED) -> PhoneLifecyclePhase.INTERRUPTED
        else -> PhoneLifecyclePhase.BACKGROUND
      }
    }
  }
}
