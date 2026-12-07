package com.opensteer.phonebrowser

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
    "background",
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
)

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
    latestEpoch = maxOf(latestEpoch, epoch)
    if (fullSuspend) pendingFullSuspend = true
    if (cancelPersonChooser) pendingCancelPersonChooser = true
    latestReason = reason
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

  @Synchronized fun beginRemoteAction(nowMs: Long) {
    activeRemoteActions += 1
    lastRemoteInteractionMs = nowMs
  }

  @Synchronized fun endRemoteAction(nowMs: Long) {
    activeRemoteActions = (activeRemoteActions - 1).coerceAtLeast(0)
    lastRemoteInteractionMs = nowMs
  }

  @Synchronized fun recordRemoteInteraction(nowMs: Long) {
    lastRemoteInteractionMs = nowMs
  }

  @Synchronized fun recordPersonTouch(nowMs: Long) {
    lastPersonTouchMs = nowMs
    if (activeRemoteActions == 0) {
      lastRemoteInteractionMs = null
    }
  }

  @Synchronized fun reset() {
    activeRemoteActions = 0
    lastRemoteInteractionMs = null
    lastPersonTouchMs = null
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
