package com.opensteer.phonebrowser

import java.util.concurrent.atomic.AtomicInteger

internal class BrowserFailure(val reason: String, message: String = reason) : RuntimeException(message) {
  val code: String get() = when (reason) {
    "unsupported-operation", "target-suspended", "target-closed", "stale-document", "stale-geometry", "ambiguous", "not-found", "not-actionable", "dialog-open", "stale-dialog", "timeout", "forbidden", "too-large", "outcome-unknown" -> reason
    "ambiguous-target" -> "ambiguous"
    "target-not-ready", "file-not-ready" -> "timeout"
    "capture-busy", "invalid-viewport", "navigation-failed" -> "not-actionable"
    "stale-input", "stale-presentation", "stale-frame" -> "stale-document"
    "browser-unavailable", "cdp-command-failed" -> "unsupported-operation"
    else -> "forbidden"
  }
}

internal class EpochGate {
  private val value = AtomicInteger()
  val epoch: Int get() = value.get()
  @Synchronized fun adopt(epoch: Int) {
    if (epoch < 0) throw BrowserFailure("stale-epoch")
    val previous = value.get()
    if (epoch < previous) throw BrowserFailure("stale-epoch")
    value.set(epoch)
  }
  @Synchronized fun advance(): Int {
    if (value.get() == Int.MAX_VALUE) throw BrowserFailure("epoch-exhausted")
    return value.incrementAndGet()
  }
  @Synchronized fun <Result> execute(issued: Int, action: () -> Result): Result {
    if (issued < 0 || issued != value.get()) throw BrowserFailure("stale-epoch")
    return action()
  }
  fun check(issued: Int) = execute(issued) { Unit }
}

internal enum class TabState { LIVE, RETAINED, DISCARDED }

internal object RetainedTabAdoption {
  fun require(epoch: Int, allocationEpoch: Int, state: TabState, session: String, generation: Int,
    previousSession: String, previousGeneration: Int, store: String, requestedStore: String?, guestOwner: String?,
    adoptLive: Boolean = false, localGuestViewer: Boolean = false) {
    val localGuest = localGuestViewer && requestedStore == null && guestOwner?.startsWith("local-") == true
    val allowLive = adoptLive && (localGuest || (requestedStore != null && guestOwner == null))
    val validEpoch = if (allowLive) epoch >= allocationEpoch else epoch > allocationEpoch
    if (!validEpoch || (state == TabState.LIVE && !allowLive) || session != previousSession || generation != previousGeneration ||
      (if (requestedStore == null) !localGuest && guestOwner != previousSession else requestedStore != store || guestOwner != null)) throw BrowserFailure("forbidden")
  }
}

internal object BrowserUrlPolicy {
  private val inPageSchemes = setOf("http", "https", "about", "blob", "data")
  private val otherAppSchemes = setOf("mailto", "tel", "sms")

  fun opensInPage(url: String): Boolean = scheme(url) in inPageSchemes
  fun opensOtherApp(url: String): Boolean = scheme(url) in otherAppSchemes
  private fun scheme(url: String) = url.substringBefore(':', "").lowercase()

  fun validateHttpUrl(url: String): String {
    if (url.length > 8192) throw BrowserFailure("too-large")
    val uri = try { java.net.URI(url) } catch (_: Exception) { throw BrowserFailure("invalid-url") }
    if (uri.scheme?.lowercase() !in setOf("https", "http") || uri.host.isNullOrBlank() || uri.rawUserInfo != null) {
      throw BrowserFailure("unsupported-operation")
    }
    return url
  }

  fun validateNavigationTarget(url: String): String {
    if (url == "about:blank") return url
    return validateHttpUrl(url)
  }
}

internal data class BrowserQualification(val browser: Boolean, val sharedControl: Boolean, val fileStaging: Boolean, val cdpBoundary: Boolean) {
  companion object {
    fun from(receipts: Map<String, Any?>, release: Boolean, disabled: Boolean): BrowserQualification {
      val browser = receipts["native browser"] == true
      val shared = browser && receipts["native input"] == true && receipts["native picture"] == true
      return BrowserQualification(browser, shared, browser && receipts["native staging"] == true,
        shared && release && disabled && receipts["passed"] == true && receipts["clipboard denial"] == true)
    }
    val full = BrowserQualification(true, true, true, true)
  }
}

/**
 * Remembers that the self-test passed. What it proves belongs to this app, this WebView and this Android
 * (`subject`), so it is not run again until one of them changes. Only a full pass is kept.
 */
internal class SelfTestProof(private val file: java.io.File, private val subject: String) {
  /** As this process started: a pass from now on is for the next one. */
  val holds = try { file.readText() == subject } catch (_: java.io.IOException) { false }
  fun keep() { try { file.parentFile?.mkdirs(); file.writeText(subject) } catch (_: java.io.IOException) { } }
}

internal data class PoolFencePlan(
  val suspended: List<String>,
  val discarded: List<String>,
  val exempted: String?,
)

internal class PoolLedger(private val liveLimit: Int = 2, private val retainedLimit: Int = 4) {
  private val states = linkedMapOf<String, TabState>()
  private val retained = linkedSetOf<String>()
  /** The page the person was last shown, for as long as it stays live, whether or not its screen does. */
  var shown: String? = null
    private set
  fun show(tabId: String?) { shown = tabId }
  fun state(tabId: String) = states[tabId] ?: throw BrowserFailure("target-closed")
  // Reserve without borrowing either live slot. Commit to the LRU only after construction.
  fun reserve(tabId: String) {
    if (states.containsKey(tabId)) throw BrowserFailure("tab-exists")
    states[tabId] = TabState.DISCARDED
  }
  fun create(tabId: String) {
    if (states.containsKey(tabId)) throw BrowserFailure("tab-exists")
    if (states.values.count { it == TabState.LIVE } >= liveLimit) throw BrowserFailure("target-suspended")
    states[tabId] = TabState.LIVE
  }
  fun resume(tabId: String): TabState {
    val previous = state(tabId)
    if (previous != TabState.LIVE && states.values.count { it == TabState.LIVE } >= liveLimit) throw BrowserFailure("target-suspended")
    retained.remove(tabId)
    states[tabId] = TabState.LIVE
    return previous
  }
  /**
   * Lets the oldest pages go to make room, but never `next`, which is about to leave this list.
   * With no page shown, as behind the tab grid, the one just left keeps the place it had.
   */
  fun retain(tabId: String, next: String? = null): List<String> {
    state(tabId)
    if (shown == tabId) shown = null
    retained.remove(tabId)
    retained.add(tabId)
    states[tabId] = TabState.RETAINED
    val discarded = mutableListOf<String>()
    val room = retainedLimit + if (shown == null && next == null) 1 else 0
    while (retained.count { it != next } > room) {
      val oldest = retained.first { it != next }
      retained.remove(oldest)
      states[oldest] = TabState.DISCARDED
      discarded.add(oldest)
    }
    return discarded
  }
  fun discard(tabId: String) { state(tabId); if (shown == tabId) shown = null; retained.remove(tabId); states[tabId] = TabState.DISCARDED }
  fun destroy(tabId: String) { if (shown == tabId) shown = null; states.remove(tabId); retained.remove(tabId) }
  fun retainedIds() = retained.toList()
  fun applyFence(exemptTabId: String? = null): PoolFencePlan {
    val liveIds = states.entries.filter { it.value == TabState.LIVE }.map { it.key }
    val suspended = mutableListOf<String>()
    val discarded = mutableListOf<String>()
    var exempted: String? = null
    for (id in liveIds) {
      if (exemptTabId != null && id == exemptTabId) {
        exempted = id
        continue
      }
      suspended.add(id)
      discarded.addAll(retain(id))
    }
    return PoolFencePlan(suspended, discarded, exempted)
  }
}

internal object AnchorMath {
  fun offset(previous: Double, elementTop: Double?, wantedTop: Double, maximum: Double): Double {
    val candidate = if (elementTop != null && elementTop.isFinite()) previous + elementTop - wantedTop else previous
    return candidate.coerceIn(0.0, maximum.coerceAtLeast(0.0))
  }
}

internal class InputSequences {
  private data class Lane(val generation: Long, val sequence: Long)
  private val lanes = mutableMapOf<Pair<String, String>, Lane>()
  fun accept(channel: String, message: Map<String, Any?>) {
    val sequence = NativeIntegers.parse((message["inputSequence"] as? Number)?.toDouble() ?: Double.NaN)
    accept(channel, message["producerId"] as? String ?: throw BrowserFailure("forbidden"),
      NativeIntegers.parse((message["inputGeneration"] as? Number)?.toDouble() ?: Double.NaN),
      if (message["inputSequenceStart"] == null) sequence else NativeIntegers.parse((message["inputSequenceStart"] as? Number)?.toDouble() ?: Double.NaN),
      sequence)
  }
  fun accept(channel: String, producer: String, generation: Long, start: Long, sequence: Long) {
    if (producer.isBlank() || generation < 0 || start < 0 || sequence < start) throw BrowserFailure("forbidden")
    val key = channel to producer
    val old = lanes[key]
    if (old != null && (generation < old.generation || generation == old.generation && start <= old.sequence)) throw BrowserFailure("stale-input")
    lanes[key] = Lane(generation, sequence)
  }
  fun clear() = lanes.clear()
}

internal class CdpPermits(private val onEmpty: () -> Unit = {}) {
  private val values = mutableMapOf<String, Pair<Int, String>>()
  @Synchronized fun grant(id: String, epoch: Int, channel: String) { values[id] = epoch to channel }
  @Synchronized fun require(id: String, epoch: Int): String {
    val permit = values[id] ?: throw BrowserFailure("forbidden")
    if (permit.first != epoch) throw BrowserFailure("stale-epoch")
    return permit.second
  }
  @Synchronized fun remove(id: String) { if (values.remove(id) != null && values.isEmpty()) onEmpty() }
  @Synchronized fun empty() = values.isEmpty()
  @Synchronized fun clear() { val hadValues = values.isNotEmpty(); values.clear(); if (hadValues) onEmpty() }
}

internal object RequestDeadline {
  private val deadline = ThreadLocal<Long>()
  fun current(): Long = deadline.get() ?: (System.nanoTime() + 30_000_000_000L)
  fun check(value: Long = current()) { if (System.nanoTime() >= value) throw BrowserFailure("timeout") }
  fun remaining(value: Long = current()): Long { check(value); return ((value-System.nanoTime())/1_000_000).coerceAtLeast(1).coerceAtMost(10000) }
  fun <T> within(value: Long, action: () -> T): T {
    val previous = deadline.get()
    deadline.set(value)
    return try { check(value); action() } finally { if (previous == null) deadline.remove() else deadline.set(previous) }
  }
  fun <T> cleanup(action: () -> T): T = within(System.nanoTime() + 10_000_000_000L, action)
}

internal object NativeIntegers {
  fun parse(value: Double, maximum: Long = 9007199254740991L): Long {
    if (!value.isFinite() || value < 0 || value % 1.0 != 0.0 || value > maximum.toDouble()) throw BrowserFailure("forbidden")
    return value.toLong()
  }
}

/** An agent's capture raster: the captured region at the WebView's own pixels, within bounds. */
internal object CaptureRaster {
  fun size(width: Double, height: Double): Pair<Int,Int> {
    if (listOf(width,height).any { !it.isFinite() } || width <= 0 || height <= 0) throw BrowserFailure("invalid-viewport")
    if (width > 7680 || height > 4320) throw BrowserFailure("too-large")
    val w = Math.round(width).toInt().coerceAtLeast(1); val h = Math.round(height).toInt().coerceAtLeast(1)
    if (w !in 1..7680 || h !in 1..4320 || w.toLong()*h > 16777216) throw BrowserFailure("too-large")
    return w to h
  }
}

internal object DownloadCookies {
  fun maySend(documentUrl: String, downloadUrl: String): Boolean = try {
    val source = java.net.URI(documentUrl); val target = java.net.URI(downloadUrl)
    fun port(uri: java.net.URI) = if (uri.port >= 0) uri.port else if (uri.scheme.equals("https",true)) 443 else 80
    source.scheme?.lowercase() in setOf("http","https") && source.scheme.equals(target.scheme,true) && source.host != null && source.host.equals(target.host,true) && port(source) == port(target)
  } catch (_: Exception) { false }
}

/**
 * Throttles and deduplicates rapid WebChromeClient progress ticks so intermediate updates stay
 * quiet on the RN bridge (~55ms cadence) while 0%, 100%, and first ticks emit immediately.
 */
internal class ProgressCoalescer(private val minIntervalMs: Long = 55L) {
  sealed class Decision {
    data class Emit(val value: Double) : Decision()
    data class Delayed(val delayMs: Long) : Decision()
    object Drop : Decision()
  }

  private var lastPercent: Int? = null
  private var lastEmittedAtMs: Long? = null

  fun reset() {
    lastPercent = null
    lastEmittedAtMs = null
  }

  fun evaluate(rawPercent: Int, nowMs: Long): Decision {
    val percent = rawPercent.coerceIn(0, 100)
    if (percent == lastPercent) return Decision.Drop
    val boundary = percent == 0 || percent == 100
    val previousAt = lastEmittedAtMs
    if (previousAt == null || boundary || nowMs - previousAt >= minIntervalMs) {
      lastPercent = percent
      lastEmittedAtMs = nowMs
      return Decision.Emit(percent / 100.0)
    }
    return Decision.Delayed((minIntervalMs - (nowMs - previousAt)).coerceAtLeast(1L))
  }

  fun flush(rawPercent: Int, nowMs: Long): Double? {
    val percent = rawPercent.coerceIn(0, 100)
    if (percent == lastPercent) return null
    lastPercent = percent
    lastEmittedAtMs = nowMs
    return percent / 100.0
  }
}

internal data class HistoryEntryKey(val index: Int, val url: String, val title: String)

internal data class HistorySnapshotKey(val index: Int, val entries: List<HistoryEntryKey>)

internal data class TabMetadataFingerprint(
  val generation: Int,
  val documentId: String,
  val geometryRevision: Long,
  val captureRevision: Long,
  val title: String,
  val url: String,
  val loading: Boolean,
  val navigationError: Map<String, String>?,
  val pendingUrl: String?,
  val progressPercent: Int?,
  val historyVersion: Int,
  val residency: String,
  val canGoBack: Boolean,
  val canGoForward: Boolean,
  val width: Int,
  val height: Int,
  val pageColor: String? = null,
)

/** A terminal callback is valid only for the still-pending main-frame attempt. */
internal class BrowserNavigation {
  var attempt = 0L
    private set
  var startedAttempt = -1L
    private set
  var pending: String? = null
    private set
  var error: Map<String, String>? = null
    private set
  val failedUrl get() = error?.get("failedUrl")
  /** True while a submitted attempt is still pre-commit (before Android's commit-time `onPageStarted`). */
  val isPendingPreCommit get() = pending != null && startedAttempt != attempt
  val activeAttempt get() = if (startedAttempt < 0) attempt else startedAttempt

  fun begin(url: String): Long {
    pending = url
    error = null
    return ++attempt
  }
  fun markStarted(): Long {
    startedAttempt = attempt
    return startedAttempt
  }
  fun matches(url: String): Boolean {
    val requested = pending ?: return false
    if (requested == url) return true
    // WebView adds "/" to a bare origin. Slashes inside a path are significant.
    return url == "$requested/" && requested.substringAfter("://").none { it in "/?#" }
  }
  fun canSettlePreCommitFinish(url: String, committedViewUrl: String?): Boolean =
    isPendingPreCommit && committedViewUrl != url && matches(url)
  fun finish(version: Long, url: String): Boolean {
    if (attempt != version || !matches(url)) return false
    pending = null
    return true
  }
  fun stop() { attempt++; startedAttempt = -1L; pending = null }
  fun fail(version: Long, url: String, code: Int, detail: String): Boolean {
    if (!finish(version, url)) return false
    // Some WebView providers send Chromium's cancellation as an unknown error.
    if ("ERR_ABORTED" in detail) return true
    val kind = when {
      "ERR_INTERNET_DISCONNECTED" in detail || "ERR_NETWORK_CHANGED" in detail ||
        "ERR_ADDRESS_UNREACHABLE" in detail -> "offline"
      code == -2 -> "dns"
      code == -6 -> "connection-refused"
      code == -8 -> "timeout"
      code == -7 -> "offline"
      code == -11 || "ERR_CERT_" in detail || "ERR_SSL_" in detail -> "tls"
      code == -10 || code == -16 -> "blocked"
      else -> "unknown"
    }
    error = mapOf("kind" to kind, "code" to code.toString(), "failedUrl" to url.take(16384), "detail" to detail.take(1000))
    return true
  }
  fun crash(url: String) {
    stop()
    error = mapOf("kind" to "crashed", "code" to "RENDER_PROCESS_GONE", "failedUrl" to url.take(16384))
  }
  companion object {
    fun historyWindow(index: Int, count: Int): IntRange {
      val start = (index - 25).coerceAtMost(count - 50).coerceAtLeast(0)
      return start until minOf(count, start + 50)
    }
  }
}
