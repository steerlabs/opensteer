package com.opensteer.display

import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger

/**
 * Coordinates bounded frame submission, periodic drain cancellation, and orderly teardown on
 * [PhoneDisplayView]'s serial decoder worker.
 *
 * Every submitted frame is guaranteed to settle its callback exactly once and release its
 * [pending] slot — including frames already queued behind a stalled decoder when [destroy] runs,
 * and concurrent submissions racing with [destroy] or a quitting worker looper.
 */
internal class DisplayDecodeLifecycle(
  private val maxPending: Int = 4,
  private val postToWorker: (Runnable) -> Boolean,
  private val removeDrainCallback: () -> Unit,
) {
  private val lock = Any()
  private val pendingCount = AtomicInteger(0)
  @Volatile var destroyed: Boolean = false
    private set

  val pending: Int get() = pendingCount.get()

  /**
   * Reserves a pending slot and posts [decodeTask] to the serial worker.
   *
   * - If already [destroyed], if the pending limit is exceeded, or if posting to the worker fails
   *   (e.g. looper quitting), [settle]`(false)` is invoked immediately and `pending` is restored.
   * - Otherwise [decodeTask] runs on the worker (skipped when [destroyed] became true while queued),
   *   and `finally` always decrements [pending] and invokes [settle] exactly once before any
   *   subsequently queued cleanup task runs.
   */
  fun submit(
    onRejectedBeforeWorker: () -> Unit = {},
    settle: (Boolean) -> Unit,
    decodeTask: () -> Boolean,
  ): Boolean {
    val settled = AtomicBoolean(false)
    fun finish(admitted: Boolean) {
      if (settled.compareAndSet(false, true)) settle(admitted)
    }

    val outcome = synchronized(lock) {
      if (destroyed) {
        SubmitOutcome.DESTROYED
      } else if (pendingCount.incrementAndGet() > maxPending) {
        pendingCount.decrementAndGet()
        SubmitOutcome.REJECTED
      } else {
        val posted = postToWorker(Runnable {
          var admitted = false
          try {
            if (!destroyed) {
              admitted = decodeTask()
            }
          } finally {
            pendingCount.decrementAndGet()
            finish(admitted)
          }
        })
        if (!posted) {
          pendingCount.decrementAndGet()
          SubmitOutcome.REJECTED
        } else {
          SubmitOutcome.POSTED
        }
      }
    }

    if (outcome == SubmitOutcome.POSTED) return true
    if (outcome == SubmitOutcome.REJECTED) onRejectedBeforeWorker()
    finish(false)
    return false
  }

  /**
   * Marks the decoder destroyed, removes ONLY the periodic drain callback (leaving already-queued
   * frame Runnables in the worker queue so they hit the [destroyed] guard, decrement [pending],
   * and settle cleanly), and enqueues [onCleanup] strictly after every accepted frame Runnable.
   *
   * Returns `false` if already destroyed. If posting [onCleanup] fails because the worker looper
   * already stopped, [onCleanup] runs immediately so codec/thread resources are not leaked.
   */
  fun destroy(onStateInvalidated: () -> Unit = {}, onCleanup: () -> Unit): Boolean {
    val posted = synchronized(lock) {
      if (destroyed) return false
      destroyed = true
      onStateInvalidated()
      removeDrainCallback()
      postToWorker(Runnable { onCleanup() })
    }
    if (!posted) {
      onCleanup()
    }
    return true
  }

  private enum class SubmitOutcome {
    POSTED,
    REJECTED,
    DESTROYED,
  }
}
