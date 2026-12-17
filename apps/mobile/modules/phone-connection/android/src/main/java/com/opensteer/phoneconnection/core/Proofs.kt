package com.opensteer.phoneconnection.core

import kotlinx.serialization.json.*
import org.bouncycastle.crypto.params.Ed25519PrivateKeyParameters
import org.bouncycastle.crypto.signers.Ed25519Signer
import java.net.URI

object Proofs {
    fun phoneEnrollment(mintKey: String, name: String, runnerId: String, publicKeyPem: String, devicesV1: Boolean, access: JsonObject?): JsonObject {
        val command = Wire.fields("type" to JsonPrimitive("runner.enrollment.createPhone"), "name" to JsonPrimitive(name), "idempotencyKey" to JsonPrimitive(mintKey))
        if (!devicesV1) return command
        val prepared = JsonObject(command + ("preparedIdentity" to Wire.fields("runnerId" to JsonPrimitive(runnerId), "publicKeyPem" to JsonPrimitive(publicKeyPem))))
        return if (access == null) prepared else JsonObject(prepared + ("access" to access))
    }

    fun origin(raw: String): String {
        val uri = try { URI(raw) } catch (_: Exception) { throw Refused("invalid-target") }
        Wire.requireThat(uri.scheme == "https" && uri.host != null && uri.rawUserInfo == null &&
            uri.rawQuery == null && uri.rawFragment == null && uri.rawPath in setOf("", "/") &&
            uri.host !in setOf("localhost", "127.0.0.1", "::1", "[::1]"), "invalid-target")
        return raw.trimEnd('/')
    }
    fun challenge(frame: JsonObject, auxiliary: Boolean): JsonArray {
        Wire.requireThat(frame.text("type") == if (auxiliary) "host.auxiliary.challenge" else "host.challenge")
        frame.time("expiresAt")
        if (auxiliary) {
            frame.only("challengeId", "expiresAt", "hostSessionId", "module", "nonce", "type")
            Wire.requireThat(frame.text("module") == "browser")
        } else Wire.requireThat(runCatching { frame.number("proofFormatVersion") }.getOrNull() == 2L, "needs-update")
        Wire.requireThat(Regex("rch_" + Wire.uuid.pattern).matches(frame.text("challengeId")))
        for (key in listOf("nonce", "hostSessionId")) Wire.requireThat(Regex("[A-Za-z0-9_-]{32,255}").matches(frame.text(key)))
        return JsonArray(listOf("challengeId", frame.text("challengeId"), "challengeNonce", frame.text("nonce"),
            "hostSessionId", frame.text("hostSessionId"), "challengeExpiresAt", frame.text("expiresAt")).map(::JsonPrimitive))
    }
    fun primary(challenge: JsonObject, descriptor: JsonObject, fingerprint: String, token: String?): JsonArray {
        val proof = this.challenge(challenge, false)
        return JsonArray(listOf(JsonPrimitive(if (token == null) "opensteer-runner-auth-v2" else "opensteer-runner-enroll-v2")) + proof +
            listOf(JsonPrimitive("descriptor"), descriptor) +
            if (token == null) emptyList() else listOf(JsonPrimitive("publicKeyFingerprint"), JsonPrimitive(fingerprint),
                JsonPrimitive("enrollmentTokenHash"), JsonPrimitive(Wire.digest(token.toByteArray(Charsets.UTF_8)))))
    }
    fun auxiliary(challenge: JsonObject, runnerId: String, bootId: String, ticket: String): JsonArray =
        JsonArray(listOf(JsonPrimitive("opensteer-runner-auxiliary-v1")) + this.challenge(challenge, true) +
            listOf("challengeModule", "browser", "runnerId", runnerId, "bootId", bootId, "module", "browser", "ticketDigest", Wire.digest(ticket.toByteArray(Charsets.UTF_8))).map(::JsonPrimitive))
    fun deviceSessionBind(deploymentId: String, runnerId: String, sessionId: String, issuedAt: String): JsonArray =
        JsonArray(listOf("opensteer-device-session-bind-v1", deploymentId, runnerId, sessionId, issuedAt).map(::JsonPrimitive))
    fun deviceLeave(deploymentId: String, runnerId: String, issuedAt: String): JsonArray =
        JsonArray(listOf("opensteer-device-leave-v1", deploymentId, runnerId, issuedAt).map(::JsonPrimitive))
    /** The person present for one command in one session: signed only after the phone's own prompt. */
    fun presence(deploymentId: String, sessionId: String, command: String, inputDigest: String, issuedAt: String): JsonArray =
        JsonArray(listOf("opensteer-presence-v1", deploymentId, sessionId, command, inputDigest, issuedAt).map(::JsonPrimitive))
    /** Which runner this phone's app is, for screen setup over a cable: it names a phone and grants nothing. */
    fun phoneScreen(deploymentId: String, runnerId: String, nonce: String, issuedAt: String): JsonArray =
        JsonArray(listOf("opensteer-phone-screen-v1", deploymentId, runnerId, nonce, issuedAt).map(::JsonPrimitive))
    fun sign(seed: ByteArray, transcript: JsonArray): String {
        val bytes = Wire.canonical(transcript).toByteArray(Charsets.UTF_8)
        return Wire.encode64(Ed25519Signer().run {
            init(true, Ed25519PrivateKeyParameters(seed, 0)); update(bytes, 0, bytes.size); generateSignature()
        })
    }
}
