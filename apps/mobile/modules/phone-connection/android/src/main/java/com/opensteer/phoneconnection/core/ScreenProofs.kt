package com.opensteer.phoneconnection.core

import kotlinx.serialization.json.*

/**
 * The app's answer when screen setup on a computer asks, over ADB, which phone this is. Only an
 * app signed in to that Opensteer signs; anything else says why not, and setup then goes by the
 * person's own choice.
 */
object ScreenProofs {
    const val ACTION = "com.opensteer.mobile.action.SCREEN_PROOF"
    private val deployment = Regex("dep_" + Wire.uuid.pattern)
    private val nonce = Regex("[A-Za-z0-9_-]{16,128}")

    /** `signed` is the result code `am broadcast` prints (RESULT_OK, else 0); `data` its JSON. */
    data class Answer(val signed: Boolean, val data: JsonObject)

    /** [identity] is the enrollment as stored now, or null; [sign] signs with its runner key. */
    fun answer(identity: JsonObject?, deploymentId: String?, nonce: String?, issuedAt: String, sign: (JsonArray) -> String): Answer {
        if (deploymentId == null || nonce == null || !deployment.matches(deploymentId) || !this.nonce.matches(nonce)) return refused("bad-request")
        // One being erased, left or never issued is in no Opensteer.
        val held = identity?.takeUnless {
            it.text("state") == "retiring" || it["leaveRequested"] == JsonPrimitive(true) ||
                (it.text("state") == "prepared" && it["issuanceStarted"] != JsonPrimitive(true))
        } ?: return refused("not-enrolled")
        if (held.text("deploymentId") != deploymentId) return refused("other-deployment")
        if (held.text("state") != "enrolled") return refused("not-enrolled")
        val runnerId = held.text("runnerId")
        return Answer(true, Wire.fields("version" to JsonPrimitive(1), "deploymentId" to JsonPrimitive(deploymentId),
            "runnerId" to JsonPrimitive(runnerId), "nonce" to JsonPrimitive(nonce), "issuedAt" to JsonPrimitive(issuedAt),
            "signature" to JsonPrimitive(sign(Proofs.phoneScreen(deploymentId, runnerId, nonce, issuedAt)))))
    }

    fun refused(error: String) = Answer(false, Wire.fields("version" to JsonPrimitive(1), "error" to JsonPrimitive(error)))
}
