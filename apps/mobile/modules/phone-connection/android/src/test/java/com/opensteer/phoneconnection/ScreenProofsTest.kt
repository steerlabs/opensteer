package com.opensteer.phoneconnection

import com.opensteer.phoneconnection.core.*
import kotlinx.serialization.json.*
import org.junit.Assert.*
import org.junit.Test
import java.io.File

/**
 * The screen proof the ADB shell reads during screen setup. Its transcript and signature are
 * pinned to the same vector apps/mobile/src/platform/screen-proof.test.ts checks against
 * `phoneScreenProofTranscriptBytes` in packages/core, with the device-proof vectors' runner seed.
 */
class ScreenProofsTest {
    private val vectors = Wire.parse(File(System.getProperty("device.vectors"), "device-proofs.v1.json").readText(), 65536)
    private val seed = vectors.text("runnerSeed").chunked(2).map { it.toInt(16).toByte() }.toByteArray()
    private val deploymentId = "dep_0192f4a1-0000-4000-8000-000000000001"
    private val runnerId = "rnr_0192f4a1-1111-4111-8111-111111111111"
    private val nonce = "n0nce_Of-Twenty4Chars-xyz"
    private val issuedAt = "2026-11-12T18:30:00.000Z"
    private val enrolled = Wire.fields("version" to JsonPrimitive(1), "deploymentId" to JsonPrimitive(deploymentId),
        "runnerId" to JsonPrimitive(runnerId), "state" to JsonPrimitive("enrolled"))
    private fun ask(identity: JsonObject?, deployment: String? = deploymentId, ask: String? = nonce) =
        ScreenProofs.answer(identity, deployment, ask, issuedAt) { Proofs.sign(seed, it) }

    @Test fun `transcript and signature match the TypeScript vector byte for byte`() {
        val transcript = Proofs.phoneScreen(deploymentId, runnerId, nonce, issuedAt)
        assertEquals("[\"opensteer-phone-screen-v1\",\"$deploymentId\",\"$runnerId\",\"$nonce\",\"$issuedAt\"]", Wire.canonical(transcript))
        assertEquals(SIGNATURE, Proofs.sign(seed, transcript))
    }

    @Test fun `an app signed in to that Opensteer signs, in the shape the setup reads`() {
        val answer = ask(enrolled)
        assertTrue(answer.signed)
        assertEquals("{\"version\":1,\"deploymentId\":\"$deploymentId\",\"runnerId\":\"$runnerId\",\"nonce\":\"$nonce\"," +
            "\"issuedAt\":\"$issuedAt\",\"signature\":\"$SIGNATURE\"}", answer.data.toString())
    }

    @Test fun `an app elsewhere or nowhere says so and signs nothing`() {
        var signed = false
        fun refusal(identity: JsonObject?): String {
            val answer = ScreenProofs.answer(identity, deploymentId, nonce, issuedAt) { signed = true; "" }
            assertFalse(answer.signed)
            assertEquals(setOf("version", "error"), answer.data.keys)
            return answer.data.text("error")
        }
        fun with(vararg values: Pair<String, JsonElement>) = JsonObject(enrolled + values)
        assertEquals("not-enrolled", refusal(null))
        assertEquals("other-deployment", refusal(with("deploymentId" to JsonPrimitive("dep_0192f4a1-0000-4000-8000-000000000002"))))
        assertEquals("not-enrolled", refusal(with("state" to JsonPrimitive("pending"))))
        assertEquals("not-enrolled", refusal(with("state" to JsonPrimitive("retiring"))))
        assertEquals("not-enrolled", refusal(with("leaveRequested" to JsonPrimitive(true))))
        // Prepared and never issued belongs to no Opensteer, wherever it was prepared for.
        assertEquals("not-enrolled", refusal(with("state" to JsonPrimitive("prepared"),
            "deploymentId" to JsonPrimitive("dep_0192f4a1-0000-4000-8000-000000000002"))))
        assertEquals("other-deployment", refusal(with("state" to JsonPrimitive("pending"),
            "deploymentId" to JsonPrimitive("dep_0192f4a1-0000-4000-8000-000000000002"))))
        assertFalse(signed)
    }

    @Test fun `a malformed ask is refused before the enrollment is read`() {
        for ((deployment, given) in listOf(null to nonce, deploymentId to null, "dep_x" to nonce, deploymentId to "short",
            deploymentId to "n".repeat(129), deploymentId to "has space in it, sixteen+", "$deploymentId\n" to nonce)) {
            val answer = ask(enrolled, deployment, given)
            assertFalse(answer.signed)
            assertEquals("bad-request", answer.data.text("error"))
        }
    }

    private companion object {
        const val SIGNATURE = "PopIOX_r_VIZqwxu2mpX3W2Wr2GnGCziud2pbUF6F7kCbchUkmQUcZxo-4Ryk-dP01_zvZLM7lgHE1bIBSPvAg"
    }
}
