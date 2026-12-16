package com.opensteer.phonebrowser

import expo.modules.kotlin.records.Field
import expo.modules.kotlin.records.Record
import expo.modules.kotlin.types.OptimizedRecord

// Expo's Int converter truncates doubles, so authority counters arrive as doubles and are checked first.
// Base contracts are interfaces rather than open classes so every concrete `@OptimizedRecord`
// declares its `@Field` properties directly; Pika filters inherited fake overrides out of
// `PIntrospectionData.properties`, which `RecordTypeConverter` iterates without walking `baseClass`.
interface EpochRecord : Record {
  var encodedEpoch: Double
  var epoch: Int
    get() = NativeIntegers.parse(encodedEpoch, Int.MAX_VALUE.toLong()).toInt()
    set(value) { encodedEpoch = value.toDouble() }
}

interface TabRefRecord : EpochRecord {
  var sessionId: String
  var tabId: String
  var encodedGeneration: Double
  var generation: Int
    get() = NativeIntegers.parse(encodedGeneration, Int.MAX_VALUE.toLong()).toInt()
    set(value) { encodedGeneration = value.toDouble() }
}

interface DocumentRef : TabRefRecord {
  var documentId: String
  var encodedGeometryRevision: Double
  var geometryRevision: Long
    get() = NativeIntegers.parse(encodedGeometryRevision)
    set(value) { encodedGeometryRevision = value.toDouble() }
}

@OptimizedRecord
class TabRef : TabRefRecord {
  @Field(key = "epoch") override var encodedEpoch = -1.0
  @Field override var sessionId: String = ""
  @Field override var tabId: String = ""
  @Field(key = "generation") override var encodedGeneration = -1.0
}

@OptimizedRecord
class InitializeRecord : EpochRecord {
  @Field(key = "epoch") override var encodedEpoch = -1.0
  @Field var deploymentId = ""
  @Field var runnerId = ""
}

@OptimizedRecord
class ForegroundRecord : EpochRecord {
  @Field(key = "epoch") override var encodedEpoch = -1.0
  @Field var active = false
}

@OptimizedRecord
class AgentRecord : EpochRecord {
  @Field(key = "epoch") override var encodedEpoch = -1.0
  @Field var channelId = ""
  @Field var sessionId = ""
  @Field var attachmentId = ""
  @Field var actorToken = ""
  @Field var backend = ""
}

@OptimizedRecord
class DetachAgentRecord : EpochRecord {
  @Field(key = "epoch") override var encodedEpoch = -1.0
  @Field var attachmentId = ""
}

@OptimizedRecord
class BindingRecord : Record {
  @Field var version = 0
  @Field var deploymentId = ""
  @Field var profileId = ""
  @Field var runnerId = ""
  @Field var storageInstanceId = ""
  @Field var bindingId = ""
  @Field var engine = ""
  internal fun binding(): ProfileBinding {
    if (version != 1 || engine != "android-webview" || listOf(deploymentId, profileId, runnerId, storageInstanceId, bindingId).any { it.isBlank() || it.length > 256 }) throw BrowserFailure("forbidden")
    return ProfileBinding(deploymentId, runnerId, storageInstanceId, profileId, bindingId)
  }
}

@OptimizedRecord
class ProfileRecord : EpochRecord {
  @Field(key = "epoch") override var encodedEpoch = -1.0
  @Field var binding = BindingRecord()
  @Field var initialized = false
  @Field var allocationPermit = ""
  @Field var deletionId = ""
}

@OptimizedRecord
class DeploymentRecord : EpochRecord {
  @Field(key = "epoch") override var encodedEpoch = -1.0
  @Field var deploymentId = ""
}

@OptimizedRecord
class ViewportRecord : Record {
  @Field var width = 0
  @Field var height = 0
}

@OptimizedRecord
class RestoreRecord : Record {
  @Field var sessionId = ""
  @Field(key = "generation") var encodedGeneration = -1.0
  val generation: Int get() = NativeIntegers.parse(encodedGeneration, Int.MAX_VALUE.toLong()).toInt()
}

@OptimizedRecord
class CreateTabRecord : EpochRecord {
  @Field(key = "epoch") override var encodedEpoch = -1.0
  @Field var binding: BindingRecord? = null
  @Field var deploymentId = ""
  @Field var runnerId = ""
  @Field var sessionId = ""
  @Field var tabId = ""
  @Field var allocationPermit = ""
  @Field var storeHandle: String? = null
  @Field var state = "live"
  @Field var viewport = ViewportRecord()
  @Field var url: String? = null
  @Field var navigationId: String? = null
  @Field var restoreFrom: RestoreRecord? = null
  @Field var adoptLive = false
}

@OptimizedRecord
class SuspendRecord : TabRefRecord {
  @Field(key = "epoch") override var encodedEpoch = -1.0
  @Field override var sessionId: String = ""
  @Field override var tabId: String = ""
  @Field(key = "generation") override var encodedGeneration = -1.0
  @Field var state = "retained"
}

@OptimizedRecord
class MountRecord : TabRefRecord {
  @Field(key = "epoch") override var encodedEpoch = -1.0
  @Field override var sessionId: String = ""
  @Field override var tabId: String = ""
  @Field(key = "generation") override var encodedGeneration = -1.0
  @Field var hostId = ""
  @Field var presentationGeneration = -1
  @Field var interactive = true
}

@OptimizedRecord
class UnmountRecord : TabRefRecord {
  @Field(key = "epoch") override var encodedEpoch = -1.0
  @Field override var sessionId: String = ""
  @Field override var tabId: String = ""
  @Field(key = "generation") override var encodedGeneration = -1.0
  @Field var presentationGeneration = -1
}

@OptimizedRecord
class ResizeRecord : DocumentRef {
  @Field(key = "epoch") override var encodedEpoch = -1.0
  @Field override var sessionId: String = ""
  @Field override var tabId: String = ""
  @Field(key = "generation") override var encodedGeneration = -1.0
  @Field override var documentId: String = ""
  @Field(key = "geometryRevision") override var encodedGeometryRevision = -1.0
  @Field var width = 0
  @Field var height = 0
}

@OptimizedRecord
class NavigateRecord : DocumentRef {
  @Field(key = "epoch") override var encodedEpoch = -1.0
  @Field override var sessionId: String = ""
  @Field override var tabId: String = ""
  @Field(key = "generation") override var encodedGeneration = -1.0
  @Field override var documentId: String = ""
  @Field(key = "geometryRevision") override var encodedGeometryRevision = -1.0
  @Field(key = "historyIndex") var encodedHistoryIndex: Double? = null
  val historyIndex: Int get() = NativeIntegers.parse(encodedHistoryIndex ?: -1.0, Int.MAX_VALUE.toLong()).toInt()
  @Field var kind = ""
  @Field var url: String? = null
  @Field var ignoreCache = false
  @Field var navigationId: String? = null
  @Field var channelId: String? = null
}

@OptimizedRecord
class DialogRecord : DocumentRef {
  @Field(key = "epoch") override var encodedEpoch = -1.0
  @Field override var sessionId: String = ""
  @Field override var tabId: String = ""
  @Field(key = "generation") override var encodedGeneration = -1.0
  @Field override var documentId: String = ""
  @Field(key = "geometryRevision") override var encodedGeometryRevision = -1.0
  @Field var dialogId = ""
  @Field var accept = false
  @Field var promptText: String? = null
  @Field var channelId: String? = null
}

@OptimizedRecord
class UploadRecord : DocumentRef {
  @Field(key = "epoch") override var encodedEpoch = -1.0
  @Field override var sessionId: String = ""
  @Field override var tabId: String = ""
  @Field(key = "generation") override var encodedGeneration = -1.0
  @Field override var documentId: String = ""
  @Field(key = "geometryRevision") override var encodedGeometryRevision = -1.0
  @Field var chooserId = ""
  @Field var stagedFileIds: List<String> = emptyList()
}

@OptimizedRecord
class ViewerRecord : DocumentRef {
  @Field(key = "epoch") override var encodedEpoch = -1.0
  @Field override var sessionId: String = ""
  @Field override var tabId: String = ""
  @Field(key = "generation") override var encodedGeneration = -1.0
  @Field override var documentId: String = ""
  @Field(key = "geometryRevision") override var encodedGeometryRevision = -1.0
  @Field var channelId = ""
  @Field var message: Map<String, Any?> = emptyMap()
}

/** The Host's `media.start` for a live tab: its stream handle, picture budget and least generation. */
@OptimizedRecord
class MediaStartRecord : TabRefRecord {
  @Field(key = "epoch") override var encodedEpoch = -1.0
  @Field override var sessionId: String = ""
  @Field override var tabId: String = ""
  @Field(key = "generation") override var encodedGeneration = -1.0
  @Field var channelId = ""
  @Field(key = "stream") var encodedStream = -1.0
  @Field var maxLongSide = 0
  @Field var maxFps = 0
  @Field var minGeneration: Int? = null
  val stream: Long get() = NativeIntegers.parse(encodedStream, 0xffff_ffffL)
}

@OptimizedRecord
class MediaStopRecord : EpochRecord {
  @Field(key = "epoch") override var encodedEpoch = -1.0
  @Field(key = "stream") var encodedStream = -1.0
  val stream: Long get() = NativeIntegers.parse(encodedStream, 0xffff_ffffL)
}

@OptimizedRecord
class ClipRecord : Record {
  @Field var x = 0.0
  @Field var y = 0.0
  @Field var width = 0.0
  @Field var height = 0.0
}

@OptimizedRecord
class CaptureRecord : DocumentRef {
  @Field(key = "epoch") override var encodedEpoch = -1.0
  @Field override var sessionId: String = ""
  @Field override var tabId: String = ""
  @Field(key = "generation") override var encodedGeneration = -1.0
  @Field override var documentId: String = ""
  @Field(key = "geometryRevision") override var encodedGeometryRevision = -1.0
  @Field var channelId = ""
  @Field var requestId = ""
  @Field var attachmentId = ""
  @Field var format = "jpeg"
  @Field var quality: Double? = null
  @Field var clip: ClipRecord? = null
}

@OptimizedRecord
class PreviewRecord : EpochRecord {
  @Field(key = "epoch") override var encodedEpoch = -1.0
  @Field var surfaceId = ""
  @Field var maxWidth = PreviewCapturePolicy.DEFAULT_WIDTH.toDouble()
  @Field var quality = PreviewCapturePolicy.DEFAULT_QUALITY.toDouble()
  @Field(key = "expectedGeneration") var encodedExpectedGeneration: Double? = null
  @Field var expectedDocumentId: String? = null
  @Field var expectedUrl: String? = null
}

@OptimizedRecord
class AuthorizeRecord : EpochRecord {
  @Field(key = "epoch") override var encodedEpoch = -1.0
  @Field var channelId = ""
  @Field var actorToken = ""
  @Field var attachmentId = ""
}

@OptimizedRecord
class OpenPipeRecord : DocumentRef {
  @Field(key = "epoch") override var encodedEpoch = -1.0
  @Field override var sessionId: String = ""
  @Field override var tabId: String = ""
  @Field(key = "generation") override var encodedGeneration = -1.0
  @Field override var documentId: String = ""
  @Field(key = "geometryRevision") override var encodedGeometryRevision = -1.0
  @Field var attachmentId = ""
}

@OptimizedRecord
class SendCdpRecord : DocumentRef {
  @Field(key = "epoch") override var encodedEpoch = -1.0
  @Field override var sessionId: String = ""
  @Field override var tabId: String = ""
  @Field(key = "generation") override var encodedGeneration = -1.0
  @Field override var documentId: String = ""
  @Field(key = "geometryRevision") override var encodedGeometryRevision = -1.0
  @Field var pipeHandle = ""
  @Field var id = 0
  @Field var method = ""
  @Field var params: Map<String, Any?> = emptyMap()
}

@OptimizedRecord
class ClosePipeRecord : EpochRecord {
  @Field(key = "epoch") override var encodedEpoch = -1.0
  @Field var pipeHandle = ""
}

@OptimizedRecord
class ReleaseCdpRecord : EpochRecord {
  @Field(key = "epoch") override var encodedEpoch = -1.0
  @Field var attachmentId = ""
}

@OptimizedRecord
class StageRecord : EpochRecord {
  @Field(key = "epoch") override var encodedEpoch = -1.0
  @Field var attachmentId = ""
  @Field var sessionId = ""
  @Field var fileId = ""
  @Field var name = ""
  @Field var offset = 0L
  @Field var data = ""
  @Field var size: Long? = null
}

@OptimizedRecord
class SessionFilesRecord : EpochRecord {
  @Field(key = "epoch") override var encodedEpoch = -1.0
  @Field var sessionId = ""
}

@OptimizedRecord
class CancelDownloadRecord : EpochRecord {
  @Field(key = "epoch") override var encodedEpoch = -1.0
  @Field var sessionId = ""
  @Field var downloadId = ""
}
