package com.opensteer.agentphone.display

import com.opensteer.agentphone.control.Budget
import com.opensteer.agentphone.control.Cancellation
import com.opensteer.agentphone.control.Device
import com.opensteer.agentphone.control.Effect
import com.opensteer.agentphone.control.PhoneDesk
import com.opensteer.agentphone.wire.AndroidPhoneWire
import com.opensteer.agentphone.wire.DisplayState
import com.opensteer.agentphone.wire.Foreground
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.IOException
import java.lang.reflect.Proxy

/**
 * Nothing is captured before a look at the window in front that worked, made since the stream started
 * or the screen was last hidden: a failed look counting, an earlier look counting, a look overlapped
 * by the change it should follow, the wake helper hiding Opensteer, or a look outliving its stream.
 */
class WindowWatchTest {
    private class Clock {
        private class Turn(val at: Long, val order: Int, val lane: Any, val task: Runnable)
        private val turns = mutableListOf<Turn>()
        private var order = 0
        var now = 0L
        val waiting: Int get() = turns.size
        fun lane() = object : Turns {
            override fun post(task: Runnable, delayMs: Long) { turns += Turn(now + delayMs, order++, this, task) }
            override fun remove(task: Runnable) { turns.removeAll { it.lane === this && it.task === task } }
        }
        fun runUntil(end: Long) {
            while (true) {
                val next = turns.filter { it.at <= end }.minWithOrNull(compareBy({ it.at }, { it.order })) ?: break
                turns.remove(next)
                now = maxOf(now, next.at)
                next.task.run()
            }
            now = end
        }
    }

    private inner class Phone {
        var display = DisplayState(1080, 2400, 0, interactive = true, locked = false, secureLock = false)
        var front: String? = "com.example.app"
        var broken = false
        var helper = false
        var duringLook: () -> Unit = {}
        var duringWake: () -> Unit = {}
        val device = Proxy.newProxyInstance(Device::class.java.classLoader, arrayOf(Device::class.java)) { _, method, _ ->
            when (method.name) {
                "display" -> display
                "contentlessHelperShowing" -> helper
                "foreground" -> {
                    if (broken) { log += "${clock.now} look failed"; throw IOException("No accessibility connection") }
                    log += "${clock.now} look"
                    front?.let { Foreground(it, null) }.also { duringLook() }
                }
                "wake" -> { log += "${clock.now} wake"; duringWake(); Effect.DONE }
                else -> error("Unexpected ${method.name}")
            }
        } as Device
    }

    private val clock = Clock()
    private val log = mutableListOf<String>()
    private val phone = Phone()
    private val desk = PhoneDesk(phone.device, { 0L }, { "obs" }, { false })
    private val lane = clock.lane()
    private var capturing = false
    private lateinit var watch: WindowWatch

    /** What `DisplayStream.reconcile` does with the same two answers. */
    private fun reconcile() {
        if (desk.displayProtection() != null) {
            if (capturing) log += "${clock.now} hide"
            capturing = false
        } else if (watch.admits() && !capturing) {
            capturing = true
            log += "${clock.now} capture"
        }
    }

    private fun start() {
        desk.protectionChanged = { lane.post({ reconcile() }) }
        watch = WindowWatch(desk, clock.lane(), lane, ::reconcile) { log += "${clock.now} failed"; watch.end() }
        watch.start()
        // The data socket opens.
        lane.post({ reconcile() })
    }

    private fun screen(on: Boolean) = desk.displayChanged(phone.display.copy(interactive = on).also { phone.display = it })

    @Test fun aStreamWaitsForALookThatWorkedAndAsksOnceASecond() {
        desk.windowsChanged()
        log.clear()
        phone.broken = true
        start()
        clock.runUntil(1_500)
        phone.broken = false
        clock.runUntil(2_500)
        assertEquals(listOf("0 look failed", "1000 look failed", "2000 look", "2000 capture"), log)
    }

    @Test fun opensteerInFrontIsNeverCapturedAtTheStart() {
        // The event that would have said so was lost.
        desk.windowsChanged()
        phone.front = AndroidPhoneWire.AGENT_PHONE_PACKAGE
        start()
        clock.runUntil(3_500)
        assertEquals("opensteer-app", desk.displayProtection())
        assertTrue(log.none { it.endsWith("capture") })
        phone.front = "com.example.app"
        clock.runUntil(4_000)
        assertEquals(listOf("4000 look", "4000 capture"), log.takeLast(2))
    }

    @Test fun aResumedScreenIsLookedAtAtOnceAndBeforeItIsCaptured() {
        start()
        clock.runUntil(100)
        for (hide in listOf<(Boolean) -> Unit>({ screen(!it) }, { desk.paused = it })) {
            hide(true)
            clock.runUntil(clock.now + 250)
            assertEquals("hide", log.last().substringAfter(' '))
            hide(false)
            val at = clock.now
            clock.runUntil(at)
            assertEquals(listOf("$at look", "$at capture"), log.takeLast(2))
        }
    }

    @Test fun aResumeThatRevealsOpensteerStaysHidden() {
        start()
        clock.runUntil(100)
        screen(false)
        clock.runUntil(1_200)
        phone.front = AndroidPhoneWire.AGENT_PHONE_PACKAGE
        log.clear()
        screen(true)
        clock.runUntil(5_000)
        assertTrue(log.isNotEmpty() && log.none { it.endsWith("capture") })
    }

    @Test fun aLookOverlappedByTheChangeIsMadeAgain() {
        screen(false)
        start()
        phone.duringLook = { phone.duringLook = {}; screen(true); phone.front = AndroidPhoneWire.AGENT_PHONE_PACKAGE }
        clock.runUntil(10)
        assertEquals(listOf("0 look", "0 look"), log)
        assertEquals("opensteer-app", desk.displayProtection())
    }

    @Test fun nothingIsCapturedWhileTheWakeHelperHidesTheWindowInFront() {
        start()
        clock.runUntil(100)
        screen(false)
        clock.runUntil(1_500)
        log.clear()
        phone.duringWake = {
            phone.helper = true
            screen(true)
            clock.runUntil(1_800)
            assertTrue(log.none { it.endsWith("capture") })
            phone.helper = false
        }
        desk.wake(Budget({ clock.now }, 10_000, Cancellation())) {}
        clock.runUntil(1_800)
        assertEquals(listOf("1500 look", "1500 wake", "1800 look", "1800 capture"), log)
    }

    @Test fun aHelperThatStaysIsRetriedUntilItIsGone() {
        phone.helper = true
        start()
        clock.runUntil(2_900)
        assertEquals(emptyList<String>(), log)
        phone.helper = false
        clock.runUntil(3_000)
        assertEquals(listOf("3000 look", "3000 capture"), log)
    }

    /** Android's own dialogs have the package `android`, which names no app; the person must still see them. */
    @Test fun aWindowThatNamesNoAppIsShownUnlessOpensteerWasInFront() {
        phone.front = null
        start()
        clock.runUntil(10)
        assertEquals(listOf("0 look", "0 capture"), log)
        desk.windowChanged(true)
        clock.runUntil(5_500)
        assertEquals("opensteer-app", desk.displayProtection())
        assertTrue(!capturing)
    }

    @Test fun aPhoneThatNeverAnswersEndsTheStreamWithAReason() {
        desk.windowsChanged()
        phone.broken = true
        start()
        clock.runUntil(60_000)
        assertEquals(10, log.count { it.endsWith("look failed") })
        assertEquals("9000 failed", log.last())
        assertEquals(0, clock.waiting)
    }

    @Test fun aHiddenScreenIsNoFailure() {
        phone.broken = true
        screen(false)
        start()
        clock.runUntil(60_000)
        assertTrue(log.none { it.endsWith(" failed") && !it.endsWith("look failed") })
        phone.broken = false
        screen(true)
        clock.runUntil(60_000)
        assertEquals(listOf("60000 look", "60000 capture"), log.takeLast(2))
    }

    @Test fun noLookOutlivesItsStream() {
        start()
        clock.runUntil(3_600_000)
        val looks = log.count { it.endsWith("look") }
        assertEquals(3_601, looks)
        watch.end()
        assertEquals(0, clock.waiting)
        screen(false); screen(true)
        clock.runUntil(7_200_000)
        assertEquals(looks, log.count { it.endsWith("look") })
    }
}
