package com.opensteer.phonebrowser

import com.opensteer.phoneconnection.BrowserTransport
import com.opensteer.phoneconnection.MediaUplink
import com.opensteer.phoneconnection.core.Refused
import com.opensteer.phoneconnection.core.text
import kotlinx.serialization.json.*

internal class PhoneBrowserServices(
  private val gate: EpochGate,
  private val transport: () -> BrowserTransport,
  private val binding: (String) -> Map<String, Any>,
  private val current: (PhoneBrowserArtifact) -> Boolean,
) : PhoneBrowserAuthority, PhoneBrowserSink {
  private fun <Result> admitted(epoch: Int, action: (BrowserTransport) -> Result): Result {
    gate.check(epoch)
    return try { action(transport()).also { gate.check(epoch) } }
    catch (_: Refused) { throw BrowserFailure("forbidden") }
  }
  override fun requireAllocation(epoch: Int, permit: String, sessionId: String?, storeHandle: String?, binding: Map<String, Any>?, initialized: Boolean?, guestSurfaceId: String?) = admitted(epoch) { writer ->
    val claims = if (sessionId == null) writer.allocationPermit(epoch, permit).claims else writer.allocationClaims(epoch, permit, sessionId)
    if (sessionId != null && claims.text("sessionId") != sessionId) throw BrowserFailure("forbidden")
    // An agent attachment can resolve to a person's channel. Require the signed
    // restore permit itself as well as the currently admitted channel.
    if (guestSurfaceId != null && (writer.allocationPermit(epoch, permit).claims != claims ||
        claims["actor"] != JsonPrimitive("person") ||
        claims["creationOrigin"] != JsonPrimitive("person") || claims["access"] != JsonPrimitive("read-write") ||
        claims["tabRestoreVersion"] != JsonPrimitive(1) || claims["initialSurfaceId"] != JsonPrimitive(guestSurfaceId)))
      throw BrowserFailure("forbidden")
    val identity = claims["identity"] as? JsonObject ?: throw BrowserFailure("forbidden")
    val expected = binding ?: storeHandle?.let(this.binding)
    if (expected != null) {
      if (identity["kind"] != JsonPrimitive("profile-local") || identity["binding"] != nativeJson(expected)) throw BrowserFailure("forbidden")
      if (sessionId == null && initialized != null && identity["initialized"] != JsonPrimitive(initialized)) throw BrowserFailure("forbidden")
    } else if (identity["kind"] != JsonPrimitive("fresh")) throw BrowserFailure("forbidden")
  }
  override fun requireCdp(epoch: Int, channelId: String, actorToken: String, attachmentId: String): PhoneBrowserCdpGrant = admitted(epoch) { writer ->
    val agent = writer.requireAgent(epoch, channelId, actorToken, attachmentId)
    PhoneBrowserCdpGrant(agent.attachmentId, agent.sessionId)
  }
  override fun viewerActor(epoch: Int, channelId: String, sessionId: String): String? = admitted(epoch) {
    it.viewer(epoch, channelId, sessionId, true); null
  }
  override fun requireViewer(epoch: Int, channelId: String, sessionId: String, control: Boolean) = admitted(epoch) {
    it.viewer(epoch, channelId, sessionId, control); Unit
  }
  override fun <Result> withViewer(epoch: Int, channelId: String, sessionId: String, control: Boolean, operation: () -> Result): Result = admitted(epoch) {
    it.withViewer(epoch, channelId, sessionId, control, operation)
  }
  override fun requireAttachment(epoch: Int, attachmentId: String, sessionId: String, tabId: String) = admitted(epoch) {
    it.requireAttachment(epoch, attachmentId, sessionId); Unit
  }
  override fun <Result> withAttachment(epoch: Int, attachmentId: String, sessionId: String, operation: () -> Result): Result = admitted(epoch) {
    it.withAttachment(epoch, attachmentId, sessionId, operation)
  }
  override fun captureWritable(epoch: Int, channelId: String) = try {
    admitted(epoch) { it.captureWritable(epoch, channelId) }
  } catch (_: BrowserFailure) { false }
  override fun deliver(artifact: PhoneBrowserArtifact) = admitted(artifact.epoch) { writer ->
    if (!current(artifact)) throw BrowserFailure("stale-document")
    writer.requireAttachment(artifact.epoch, artifact.attachmentId, artifact.sessionId, artifact.channelId)
    writer.capture(artifact.epoch, artifact.channelId, artifact.requestId, artifact.bytes, artifact.attachmentId, { current(artifact) }) {}
  }
  /** The media uplink of the current browser module stream, once one exists. */
  fun mediaUplink(): MediaUplink? = try { transport().media } catch (_: Refused) { null }
}

internal fun nativeJson(value: Any?): JsonElement = when (value) {
  null -> JsonNull
  is String -> JsonPrimitive(value)
  is Boolean -> JsonPrimitive(value)
  is Number -> JsonPrimitive(value)
  is Map<*, *> -> JsonObject(value.entries.associate { (key, item) -> (key as String) to nativeJson(item) })
  is List<*> -> JsonArray(value.map(::nativeJson))
  else -> throw BrowserFailure("forbidden")
}
