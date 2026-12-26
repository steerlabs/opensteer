package com.opensteer.agentphone.control

import com.opensteer.agentphone.wire.DisplayInput
import org.junit.Assert.assertEquals
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test

class OwnerKeyTest {
    @Test fun releasesTabOnItsOriginalConnectionAfterFocusLeavesTheEditor() {
        var releases = 0
        val held = mutableMapOf<Int, () -> Unit>(61 to { releases++ })
        val up = DisplayInput.Key("up", "Tab", "Tab", emptyList(), null, null, null)
        // A cancelled main-thread handoff must leave the release available to reset or retry.
        assertThrows(IllegalStateException::class.java) {
            dispatchKey(up, held, { 61 }, { error("cancelled") }, { OwnerEditing.Result("refused", "no-field") })
        }
        assertTrue(held.containsKey(61))
        val result = dispatchKey(up, held, { 61 }, { it() }) { OwnerEditing.Result("refused", "no-field") }
        assertTrue(held.isEmpty())
        assertEquals("dispatched", result.outcome)
        assertEquals(1, releases)
    }
}
