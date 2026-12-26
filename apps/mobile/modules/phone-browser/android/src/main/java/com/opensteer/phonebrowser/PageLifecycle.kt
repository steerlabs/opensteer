package com.opensteer.phonebrowser

import java.util.concurrent.CompletableFuture
import java.util.concurrent.ExecutorService
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import kotlin.math.roundToInt

enum class PhoneLifecyclePhase(val wire: String) {
  ACTIVE("active"),
  INTERRUPTED("interrupted"),
  BACKGROUND("background"),
}

data class PhoneLifecycleState(val phase: PhoneLifecyclePhase, val seq: Int) {
  fun toMap(): Map<String, Any> = mapOf("phase" to phase.wire, "seq" to seq)
}

/** Single Activity-driven native lifecycle publisher with strictly monotonic sequence numbers. */
internal class PhoneLifecycle(initialPhase: PhoneLifecyclePhase = PhoneLifecyclePhase.ACTIVE) {
  private var state = PhoneLifecycleState(initialPhase, 1)
  private val listeners = linkedMapOf<Int, (PhoneLifecycleState) -> Unit>()
  private var nextId = 0

  @Synchronized fun current(): PhoneLifecycleState = state

  fun transition(phase: PhoneLifecyclePhase): PhoneLifecycleState? {
    val updated: PhoneLifecycleState
    val callbacks: List<(PhoneLifecycleState) -> Unit>
    synchronized(this) {
      if (state.phase == phase) return null
      updated = PhoneLifecycleState(phase, state.seq + 1)
      state = updated
      callbacks = listeners.values.toList()
    }
    callbacks.forEach { it(updated) }
    return updated
  }

  @Synchronized fun subscribe(listener: (PhoneLifecycleState) -> Unit): () -> Unit {
    val id = ++nextId
    listeners[id] = listener
    return { synchronized(this) { listeners.remove(id) } }
  }
}

internal object BrowserFenceDisposition {
  private val fullSuspendReasons = setOf(
    "disposed",
    "leaving",
    "deployment-removed",
    "browser-unavailable",
    "removal-persist-failed",
    "enrollment-replaced",
  )

  private val teardownReasons = setOf(
    "disposed",
    "leaving",
    "deployment-removed",
    "browser-unavailable",
    "removal-persist-failed",
    "enrollment-replaced",
  )

  fun requiresFullSuspend(reason: String): Boolean = reason in fullSuspendReasons
  fun cancelsPersonChooser(reason: String): Boolean = reason in teardownReasons
}

internal data class PendingFence(
  val sequence: Int,
  val epoch: Int,
  val fullSuspend: Boolean,
  val reason: String,
  val cancelPersonChooser: Boolean = BrowserFenceDisposition.cancelsPersonChooser(reason),
) {
  // Cleanup accumulates across fences, but the newest owner decides whether to resume.
  fun resume(foreground: Boolean) = foreground && !BrowserFenceDisposition.requiresFullSuspend(reason)
}

internal class PendingFenceTracker {
  private var nextSequence = 0
  private var appliedSequence = 0
  private var latestEpoch = 0
  private var pendingFullSuspend = false
  private var pendingCancelPersonChooser = false
  private var latestReason = ""

  @Synchronized fun record(
    epoch: Int,
    reason: String,
    fullSuspend: Boolean,
    cancelPersonChooser: Boolean = BrowserFenceDisposition.cancelsPersonChooser(reason),
  ): PendingFence {
    nextSequence += 1
    if (epoch >= latestEpoch) {
      latestEpoch = epoch
      latestReason = reason
    }
    if (fullSuspend) pendingFullSuspend = true
    if (cancelPersonChooser) pendingCancelPersonChooser = true
    return PendingFence(nextSequence, latestEpoch, pendingFullSuspend, latestReason, pendingCancelPersonChooser)
  }

  @Synchronized fun takePending(): PendingFence? {
    if (appliedSequence >= nextSequence) return null
    appliedSequence = nextSequence
    val pending = PendingFence(appliedSequence, latestEpoch, pendingFullSuspend, latestReason, pendingCancelPersonChooser)
    pendingFullSuspend = false
    pendingCancelPersonChooser = false
    return pending
  }
}

/**
 * Tracks whether interactions on a tab came from a remote viewer/agent versus confirmed local
 * person interaction, so remote-triggered dialogs/choosers never receive the local-person fence
 * exemption even when the tab is interactively mounted. Once a remote interaction occurs,
 * ownership stays remote until an explicit local person interaction occurs (never by timer).
 */
internal class TabInteractionOrigin {
  @Volatile var activeRemoteActions: Int = 0
    private set
  private var lastRemoteInteractionMs: Long? = null
  private var lastPersonTouchMs: Long? = null
  /** The person touched the page itself, and it has not yet asked them anything for that. */
  private var unspentTouch = false

  @Synchronized fun beginRemoteAction(nowMs: Long) {
    activeRemoteActions += 1
    lastRemoteInteractionMs = nowMs
    unspentTouch = false
  }

  @Synchronized fun endRemoteAction(nowMs: Long) {
    activeRemoteActions = (activeRemoteActions - 1).coerceAtLeast(0)
    lastRemoteInteractionMs = nowMs
    unspentTouch = false
  }

  @Synchronized fun recordRemoteInteraction(nowMs: Long) {
    lastRemoteInteractionMs = nowMs
    unspentTouch = false
  }

  /** `onPage`: a touch on the page, not on the app's own controls around it. */
  @Synchronized fun recordPersonTouch(nowMs: Long, onPage: Boolean = false) {
    lastPersonTouchMs = nowMs
    if (onPage) unspentTouch = true
    if (activeRemoteActions == 0) {
      lastRemoteInteractionMs = null
    }
  }

  /** Uses up the person's touch on the page. False when there was none since an agent, or since the last question. */
  @Synchronized fun spendTouch(): Boolean = unspentTouch.also { unspentTouch = false }

  @Synchronized fun reset() {
    activeRemoteActions = 0
    lastRemoteInteractionMs = null
    lastPersonTouchMs = null
    unspentTouch = false
  }

  @Synchronized fun isPersonOwned(mountedInteractive: Boolean, nowMs: Long = 0L): Boolean {
    if (!mountedInteractive) return false
    if (activeRemoteActions > 0) return false
    val remoteAt = lastRemoteInteractionMs
    if (remoteAt != null) {
      val personAt = lastPersonTouchMs
      return personAt != null && personAt > remoteAt
    }
    return true
  }
}

/**
 * Decides whether `mountTab` must re-attach the WebView into the target host.
 * Even when cached `tabId` and `hostId` match, actual parent-view attachment MUST be checked
 * and restored (for example after native parked the WebView on window detach).
 */
internal object MountAttachmentPolicy {
  fun needsReattach(
    cachedTabId: String?,
    requestedTabId: String,
    cachedHostId: String?,
    requestedHostId: String,
    actualParentMatchesHost: Boolean,
  ): Boolean = !actualParentMatchesHost || cachedTabId != requestedTabId || cachedHostId != requestedHostId
}

internal enum class DetachDisposition {
  MOVE_COVERED,
  PARK_DETACHED,
}

/**
 * Decides how a detaching host releases a presented WebView without ever throwing out of
 * framework view-detachment callbacks: only a live foreground tab with a live non-finishing
 * Activity moves into the covered holder; otherwise it detaches and releases its Activity context.
 */
internal object HostDetachPolicy {
  fun decide(foreground: Boolean, tabLive: Boolean, hasLiveActivity: Boolean): DetachDisposition =
    if (foreground && tabLive && hasLiveActivity) DetachDisposition.MOVE_COVERED
    else DetachDisposition.PARK_DETACHED
}

/** Decides when the activity-owned covered holder root must be detached and cleared. */
internal object CoveredRootPolicy {
  fun shouldRelease(childCount: Int, ownerFinishingOrDestroyed: Boolean): Boolean =
    childCount <= 0 || ownerFinishingOrDestroyed
}

/**
 * Tracks attached browser host views by `hostId` and their readiness futures without retaining
 * preallocated unattached views, stale `hostId` mappings, or views from destroyed Activities.
 */
internal class HostRegistry<Host : Any> {
  private val hosts = mutableMapOf<String, Host>()
  private val hostReady = mutableMapOf<String, CompletableFuture<Unit>>()

  /**
   * Registers [host] under [id] only while [attached] is true. Any stale mapping pointing to the
   * same [host] instance under a previous id is always removed first.
   *
   * Returns `true` when [host] is attached and [ready] (laid out with positive bounds).
   */
  fun register(id: String, host: Host, attached: Boolean, ready: Boolean): Boolean {
    removeStaleIdentity(host, keepId = if (attached) id else null)
    if (!attached) return false
    val previous = hosts.put(id, host)
    if (previous != null && previous !== host && hostReady[id]?.isDone == true) {
      hostReady.remove(id)
    }
    if (ready) {
      hostReady.getOrPut(id) { CompletableFuture() }.complete(Unit)
      return true
    }
    return false
  }

  /** Removes every mapping for [host] by object identity and fails incomplete waiters on those ids. */
  fun detach(host: Host) {
    removeStaleIdentity(host, keepId = null)
  }

  fun get(id: String): Host? = hosts[id]

  fun awaitReady(id: String): CompletableFuture<Unit> =
    hostReady.getOrPut(id) { CompletableFuture() }

  /** Purges all hosts matching [predicate] (e.g. bound to a destroyed Activity) and their waiters. */
  fun purgeMatching(predicate: (Host) -> Boolean) {
    val staleIds = hosts.entries.filter { (_, host) -> predicate(host) }.map { it.key }
    for (id in staleIds) {
      hosts.remove(id)
      failIncomplete(hostReady.remove(id), "host-not-ready")
    }
  }

  /** Clears all host references and fails all pending readiness waiters on pool close. */
  fun clear() {
    hosts.clear()
    val pending = hostReady.values.toList()
    hostReady.clear()
    for (future in pending) {
      failIncomplete(future, "browser-unavailable")
    }
  }

  internal fun size(): Int = hosts.size
  internal fun readinessCount(): Int = hostReady.size

  private fun removeStaleIdentity(host: Host, keepId: String?) {
    val staleIds = hosts.entries.filter { (key, value) -> value === host && key != keepId }.map { it.key }
    for (id in staleIds) {
      hosts.remove(id)
      failIncomplete(hostReady.remove(id), "host-not-ready")
    }
  }

  private fun failIncomplete(future: CompletableFuture<Unit>?, code: String) {
    if (future != null && !future.isDone) {
      future.completeExceptionally(BrowserFailure(code))
    }
  }
}

/**
 * Coordinates single-slot off-thread capture encoding and orderly shutdown so every accepted
 * capture task recycles its raster resource, clears the busy slot, and settles its callback
 * exactly once — even when [close] cancels a queued task via `shutdownNow()` or races with
 * an in-flight worker.
 */
internal class CaptureTaskCoordinator(
  private val executor: ExecutorService,
  private val postToMain: (Runnable) -> Boolean,
) {
  private val lock = Any()
  private val busy = AtomicBoolean(false)
  @Volatile var isClosed: Boolean = false
    private set

  private interface TrackedTask {
    fun cancelIfQueued()
  }

  private val queuedOrActive = LinkedHashSet<TrackedTask>()

  val idle: Boolean get() = !busy.get()

  /** Reserves the single capture slot if open and idle. Callers failing before [submit] must call [releaseSlot]. */
  fun tryAcquireSlot(): Boolean {
    if (isClosed) return false
    if (!busy.compareAndSet(false, true)) return false
    if (isClosed) {
      busy.set(false)
      return false
    }
    return true
  }

  fun releaseSlot() {
    busy.set(false)
  }

  /**
   * Submits an off-thread encode task whose result is delivered on the main thread.
   *
   * Guarantees:
   * 1. [recycleResource] runs exactly once and never concurrently with [encodeOnWorker].
   * 2. The busy slot is released once after work finishes or a queued task is cancelled.
   * 3. Exactly one of [deliverOnMain] or [cancelSettlement] runs.
   */
  fun <Encoded> submit(
    encodeOnWorker: () -> Encoded?,
    recycleResource: () -> Unit,
    deliverOnMain: (Encoded?) -> Unit,
    cancelSettlement: () -> Unit,
  ) {
    val state = AtomicInteger(STATE_QUEUED)
    val recycled = AtomicBoolean(false)
    val settled = AtomicBoolean(false)
    val slotReleased = AtomicBoolean(false)

    fun recycleOnce() {
      if (recycled.compareAndSet(false, true)) recycleResource()
    }

    fun releaseSlotOnce() {
      if (slotReleased.compareAndSet(false, true)) busy.set(false)
    }

    fun settleCancelledOnce() {
      if (settled.compareAndSet(false, true)) cancelSettlement()
    }

    val task = object : TrackedTask {
      override fun cancelIfQueued() {
        if (state.compareAndSet(STATE_QUEUED, STATE_CANCELLED)) {
          synchronized(lock) { queuedOrActive.remove(this) }
          try {
            recycleOnce()
          } finally {
            releaseSlotOnce()
            settleCancelledOnce()
          }
        }
      }
    }

    val runnable = Runnable {
      if (!state.compareAndSet(STATE_QUEUED, STATE_RUNNING)) return@Runnable
      var postedDelivery = false
      try {
        val encoded = try {
          if (isClosed) null else encodeOnWorker()
        } catch (_: Throwable) {
          null
        } finally {
          try {
            recycleOnce()
          } finally {
            state.set(STATE_FINISHED)
            synchronized(lock) { queuedOrActive.remove(task) }
          }
        }

        postedDelivery = postToMain(Runnable {
          releaseSlotOnce()
          if (settled.compareAndSet(false, true)) {
            if (isClosed) cancelSettlement() else deliverOnMain(encoded)
          }
        })
      } finally {
        if (!postedDelivery) {
          releaseSlotOnce()
          settleCancelledOnce()
        }
      }
    }

    val accepted = synchronized(lock) {
      if (isClosed) {
        false
      } else {
        queuedOrActive.add(task)
        try {
          executor.execute(runnable)
          true
        } catch (_: Throwable) {
          queuedOrActive.remove(task)
          false
        }
      }
    }

    if (!accepted && state.compareAndSet(STATE_QUEUED, STATE_CANCELLED)) {
      try {
        recycleOnce()
      } finally {
        releaseSlotOnce()
        settleCancelledOnce()
      }
    }
  }

  /** Submits an off-thread capture task that completes directly on the worker thread. */
  fun submitWorkerOnly(
    runOnWorker: () -> Unit,
    recycleResource: () -> Unit,
    cancelSettlement: () -> Unit,
  ) {
    val state = AtomicInteger(STATE_QUEUED)
    val recycled = AtomicBoolean(false)
    val settled = AtomicBoolean(false)
    val slotReleased = AtomicBoolean(false)

    fun recycleOnce() {
      if (recycled.compareAndSet(false, true)) recycleResource()
    }

    fun releaseSlotOnce() {
      if (slotReleased.compareAndSet(false, true)) busy.set(false)
    }

    fun settleCancelledOnce() {
      if (settled.compareAndSet(false, true)) cancelSettlement()
    }

    val task = object : TrackedTask {
      override fun cancelIfQueued() {
        if (state.compareAndSet(STATE_QUEUED, STATE_CANCELLED)) {
          synchronized(lock) { queuedOrActive.remove(this) }
          try {
            recycleOnce()
          } finally {
            releaseSlotOnce()
            settleCancelledOnce()
          }
        }
      }
    }

    val runnable = Runnable {
      if (!state.compareAndSet(STATE_QUEUED, STATE_RUNNING)) return@Runnable
      try {
        if (isClosed) {
          settleCancelledOnce()
        } else {
          settled.set(true)
          runOnWorker()
        }
      } finally {
        try {
          recycleOnce()
        } finally {
          state.set(STATE_FINISHED)
          synchronized(lock) { queuedOrActive.remove(task) }
          releaseSlotOnce()
        }
      }
    }

    val accepted = synchronized(lock) {
      if (isClosed) {
        false
      } else {
        queuedOrActive.add(task)
        try {
          executor.execute(runnable)
          true
        } catch (_: Throwable) {
          queuedOrActive.remove(task)
          false
        }
      }
    }

    if (!accepted && state.compareAndSet(STATE_QUEUED, STATE_CANCELLED)) {
      try {
        recycleOnce()
      } finally {
        releaseSlotOnce()
        settleCancelledOnce()
      }
    }
  }

  /**
   * Shuts down the encoder immediately and cancels every queued (unstarted) task so its
   * raster resource is recycled, busy slot cleared, and callback settled once. Any task
   * already executing on the worker finishes its own recycle and settles as cancelled.
   */
  fun close() {
    val toCancel: List<TrackedTask>
    synchronized(lock) {
      if (isClosed) return
      isClosed = true
      executor.shutdownNow()
      toCancel = queuedOrActive.toList()
    }
    toCancel.forEach { it.cancelIfQueued() }
  }

  private companion object {
    const val STATE_QUEUED = 0
    const val STATE_RUNNING = 1
    const val STATE_CANCELLED = 2
    const val STATE_FINISHED = 3
  }
}

internal data class PageChooser(val epoch: Int, val generation: Int, val document: String, val person: Boolean) {
  fun current(epoch: Int, generation: Int, document: String?) =
    this.generation == generation && this.document == document && (person || this.epoch == epoch)
  fun survivesFence() = person
  fun shouldCancelOnFence(fullSuspend: Boolean, cancelPersonChooser: Boolean = false): Boolean =
    if (person) cancelPersonChooser else true
}

internal data class PageDialog(val epoch: Int, val generation: Int, val document: String, val person: Boolean) {
  fun current(epoch: Int, generation: Int, document: String?) =
    this.generation == generation && this.document == document && (person || this.epoch == epoch)
  fun survivesFence() = person
  fun shouldCancelOnFence(fullSuspend: Boolean) = fullSuspend || !survivesFence()
}

internal class PageClose {
  private var closed = false
  fun close(reference: Map<String, Any?>, destroy: () -> Unit, emit: (Map<String, Any?>) -> Unit) {
    if (closed) return
    closed = true
    destroy()
    emit(reference + ("type" to "closed"))
  }
}

/**
 * Match the Host's preview budget before allocating a bitmap. Keep the viewport intact
 * for the tab transition and let the grid crop its own cards.
 */
internal object PreviewCapturePolicy {
  const val MIN_WIDTH = 64
  const val MAX_WIDTH = 512
  const val MAX_HEIGHT = 640
  const val DEFAULT_WIDTH = 512
  const val MIN_QUALITY = 20
  const val MAX_QUALITY = 90
  const val DEFAULT_QUALITY = 60
  const val MAX_JPEG_BYTES = 2 * 1024 * 1024

  fun matches(
    actualGeneration: Int,
    actualDocumentId: String?,
    expectedGeneration: Int?,
    expectedDocumentId: String?,
  ): Boolean {
    if (actualDocumentId.isNullOrEmpty()) return false
    if (expectedGeneration != null && actualGeneration != expectedGeneration) return false
    if (expectedDocumentId != null && actualDocumentId != expectedDocumentId) return false
    return true
  }

  fun parseExpectedGeneration(raw: Double?): Pair<Boolean, Int?> {
    if (raw == null) return true to null
    if (!raw.isFinite() || raw < 0.0 || raw % 1.0 != 0.0 || raw > Int.MAX_VALUE.toDouble()) {
      return false to null
    }
    return true to raw.toInt()
  }

  fun clampQuality(rawQuality: Double): Int {
    if (!rawQuality.isFinite()) return DEFAULT_QUALITY
    return rawQuality.roundToInt().coerceIn(MIN_QUALITY, MAX_QUALITY)
  }

  fun targetDimensions(sourceWidth: Int, sourceHeight: Int, requestedMaxWidth: Double): Pair<Int, Int>? {
    if (sourceWidth <= 0 || sourceHeight <= 0) return null
    val maxWidth = if (requestedMaxWidth.isFinite()) {
      requestedMaxWidth.roundToInt().coerceIn(MIN_WIDTH, MAX_WIDTH)
    } else {
      DEFAULT_WIDTH
    }
    val ratio = minOf(2.5, sourceHeight.toDouble() / sourceWidth)
    val width = minOf(sourceWidth, maxWidth, (MAX_HEIGHT / ratio).toInt())
    val height = (width * ratio).roundToInt().coerceAtLeast(1)
    return width to height
  }
}

/**
 * A page whose process the system ended loads again by itself, as any phone browser's does. Only one
 * that keeps ending while it is in use stops, with an error the person can act on.
 */
internal class PageRevival {
  private val endings = ArrayDeque<Long>()

  /** Whether a page in use, whose process ended at [nowMs], loads again. */
  fun reloads(nowMs: Long): Boolean {
    endings.removeAll { nowMs - it >= WINDOW_MS }
    endings.addLast(nowMs)
    return endings.size <= RELOADS
  }

  fun reset() = endings.clear()

  companion object {
    const val RELOADS = 2
    const val WINDOW_MS = 60_000L
  }
}
