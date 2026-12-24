package com.opensteer.agentphone.display

import com.opensteer.agentphone.control.PhoneDesk

/** One thread's queue, as a `Handler` keeps it. */
internal interface Turns {
    fun post(task: Runnable, delayMs: Long = 0)
    fun remove(task: Runnable)
}

/**
 * Looks at the window in front for one stream, from its start to its end: at once, then every second,
 * because Android can report a window change late, wrongly or not at all. The stream shows the screen
 * only while [admits] says so: after a look that worked, made since the screen was last hidden or
 * shown again. A look that fails, or that the wake helper blocks, is made again a second later, and
 * the stream waits for it. Everything but the looks themselves runs on the display lane.
 */
internal class WindowWatch(
    private val desk: PhoneDesk,
    private val monitor: Turns,
    private val display: Turns,
    private val looked: () -> Unit,
    private val unreadable: () -> Unit,
) : Runnable {
    @Volatile private var ended = false
    private var asked = -1L
    private var missed = 0

    fun start() {
        // Nothing looked while nothing streamed, so what the desk knows may be old.
        desk.doubtFront()
        admits()
    }

    fun end() {
        ended = true
        monitor.remove(this)
    }

    /** Whether the stream may show the screen now. When only a look is missing it is made at once, once. */
    fun admits(): Boolean {
        val change = desk.screenChange
        if (desk.showsFront()) return true
        if (asked != change && !ended) {
            asked = change
            monitor.post(this)
        }
        return false
    }

    override fun run() {
        // An earlier request for this look, or the next second's, is this one.
        monitor.remove(this)
        if (ended) return
        runCatching { desk.windowsChanged() }
        display.post({
            if (!ended) {
                missed = if (desk.displayProtection() != null || desk.showsFront()) 0 else missed + 1
                if (missed == 0) looked() else if (missed >= MISSED_LOOKS) unreadable()
            }
        })
        monitor.post(this, LOOK_MS)
    }

    companion object {
        const val LOOK_MS = 1_000L
        /** Longer than the wake helper ever stays. By then the viewer needs a reason more than another look. */
        const val MISSED_LOOKS = 10
    }
}
