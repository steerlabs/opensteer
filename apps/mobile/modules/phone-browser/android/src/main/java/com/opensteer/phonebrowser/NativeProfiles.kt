package com.opensteer.phonebrowser

import android.content.ContentProvider
import android.content.ContentValues
import android.content.Context
import android.database.Cursor
import android.net.Uri
import android.os.Build
import android.system.Os
import android.system.OsConstants
import android.util.AtomicFile
import android.webkit.WebView
import androidx.webkit.Profile
import androidx.webkit.ProfileStore
import androidx.webkit.WebStorageCompat
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import java.io.File
import java.util.concurrent.CompletableFuture

internal class NativeProfiles(context: Context) {
  private val file = AtomicFile(File(context.noBackupFilesDir, "phone-browser/manifest.json"))
  val manifest: ProfileManifest
  private val loaded = mutableMapOf<String, Profile>()
  /** Folders made their profile's own: once in a process, so none is emptied while it is used. */
  private val owned = mutableMapOf<String, CompletableFuture<Unit>>()
  private val activeGuests = mutableSetOf<String>()
  private val guestOwners = mutableMapOf<String, String>()
  private val guestSessions = GuestSessionProfiles()
  private val denied = mutableSetOf<String>()
  private val previewRegistry = ValidatedProfileRegistry()
  val startupDeleted = mutableListOf<String>()

  init {
    val names = ProfileStore.getInstance().allProfileNames
    val persisted = try { file.openRead().bufferedReader().use { it.readText() } } catch (_: java.io.FileNotFoundException) { null }
    if (persisted == null && names.any { it.startsWith("opensteer_pb_") }) throw BrowserFailure("profile-manifest-missing")
    manifest = ProfileManifest({ persisted }, { text ->
      file.baseFile.parentFile!!.mkdirs()
      val stream = file.startWrite()
      try {
        stream.write(text.toByteArray(Charsets.UTF_8))
        stream.fd.sync()
        file.finishWrite(stream)
        val directory = Os.open(file.baseFile.parentFile!!.absolutePath, OsConstants.O_RDONLY, 0)
        try { Os.fsync(directory) } finally { Os.close(directory) }
      } catch (error: Throwable) { file.failWrite(stream); throw BrowserFailure("profile-manifest-write-failed") }
    })
    com.opensteer.phoneconnection.PhoneConnectionRuntime.get(context).retiringDeployment()?.let(manifest::retireDeployment)
    // What WebView forgot (`own`) it makes again, in the same order, so each gets its own folder back.
    val forgotten = manifest.all().filter { !it.deleted && !names.contains(it.name) }
    for (entry in forgotten) {
      val profile = ProfileStore.getInstance().getOrCreateProfile(entry.name)
      loaded[entry.handle] = profile
      // One in use cannot be deleted. It is emptied now, and deleted at the next start.
      if (entry.deletionId != null) WebViewFolder(profile).empty()
    }
    for (entry in manifest.all().filter { it.deletionId != null && it !in forgotten }) {
      if (ProfileStore.getInstance().allProfileNames.contains(entry.name)) {
        if (!ProfileStore.getInstance().deleteProfile(entry.name)) throw BrowserFailure("profile-erasure-failed")
      }
      if (ProfileStore.getInstance().allProfileNames.contains(entry.name)) throw BrowserFailure("profile-erasure-failed")
      if (!entry.deleted || entry.guest) manifest.deleted(entry.handle)
      startupDeleted.add(entry.handle)
    }
  }

  fun ensure(binding: ProfileBinding, initialized: Boolean, guest: Boolean, gate: EpochGate? = null, epoch: Int = -1, canCommit: () -> Unit = {}): CompletableFuture<ProfileEntry> {
    val previous = manifest.find(binding)
    if (previous != null && previous.guest != guest) throw BrowserFailure("forbidden")
    val entry = previous ?: manifest.create(binding, initialized, guest)
    if (entry.deleted || denied.contains(entry.handle) || entry.deletionId != null && !(entry.guest && activeGuests.contains(entry.handle))) {
      if (previous != null || !entry.guest) throw BrowserFailure("profile-erasing")
    }
    if (entry.guest) activeGuests.add(entry.handle)
    try {
      val profile = loaded.getOrPut(entry.handle) { ProfileStore.getInstance().getOrCreateProfile(entry.name) }
      val own = owned.getOrPut(entry.handle) { WebViewFolder(profile).own(entry.handle) { denied.contains(entry.handle) } }
      val result = CompletableFuture<ProfileEntry>()
      val finish = {
        canCommit()
        val current = manifest.byHandle(entry.handle)
        if (denied.contains(entry.handle) || current.deleted) throw BrowserFailure("profile-erasing")
        val ready = if (current.initialized) current else manifest.initialized(entry.handle)
        ready.also(previewRegistry::recordValidated)
      }
      own.whenComplete { _, failed ->
        try {
          if (failed != null) throw failed
          result.complete(if (gate != null) gate.execute(epoch, finish) else finish())
        } catch (error: Throwable) {
          if (failed != null) owned.remove(entry.handle, own)
          activeGuests.remove(entry.handle)
          result.completeExceptionally(error)
        }
      }
      return result
    } catch (error: Throwable) { activeGuests.remove(entry.handle); if (error is BrowserFailure) throw error; throw BrowserFailure("profile-unavailable") }
  }

  fun serving(handle: String): ProfileEntry {
    val entry = manifest.byHandle(handle)
    if (entry.deleted || denied.contains(handle) || entry.deletionId != null && !(entry.guest && activeGuests.contains(handle))) {
      previewRegistry.revoke(handle)
      throw BrowserFailure("profile-erasing")
    }
    if (!entry.initialized || !ProfileStore.getInstance().allProfileNames.contains(entry.name)) {
      previewRegistry.revoke(handle)
      throw BrowserFailure("profile-missing")
    }
    val profile = loaded.getOrPut(entry.handle) { ProfileStore.getInstance().getOrCreateProfile(entry.name) }
    if (WebViewFolder(profile).marker() != entry.handle) {
      previewRegistry.revoke(handle)
      throw BrowserFailure("profile-missing")
    }
    previewRegistry.recordValidated(entry)
    return entry
  }

  /** Cheap in-memory check for preview snapshots; avoids synchronous ProfileStore/CookieManager I/O on the UI thread. */
  fun previewToken(handle: String): Long? =
    previewRegistry.previewToken(handle, manifest.findByHandle(handle), denied.contains(handle))

  fun isPreviewTokenValid(handle: String, expectedToken: Long): Boolean =
    previewRegistry.isTokenStillValid(handle, manifest.findByHandle(handle), denied.contains(handle), expectedToken)

  fun guestOwner(handle: String): String? = guestOwners[handle]
  fun guest(deploymentId: String, runnerId: String, session: String, gate: EpochGate, epoch: Int, canCommit: () -> Unit): CompletableFuture<ProfileEntry> =
    guestSessions.getOrCreate(deploymentId, runnerId, session) {
      ensure(ProfileBinding(deploymentId, runnerId, manifest.storageInstanceId, java.util.UUID.randomUUID().toString(), java.util.UUID.randomUUID().toString()), false, true, gate, epoch, canCommit)
        .thenApply { entry -> claimGuest(entry.handle, session); entry }
    }
  fun claimGuest(handle: String, session: String) {
    if (!serving(handle).guest || !activeGuests.contains(handle) || guestOwners[handle]?.let { it != session } == true) throw BrowserFailure("forbidden")
    guestOwners[handle] = session
  }

  fun flush() { loaded.values.forEach { it.cookieManager.flush() } }

  fun erase(binding: ProfileBinding, deletionId: String, close: (String) -> Unit): CompletableFuture<Map<String, String>> {
    val entry = manifest.find(binding) ?: throw BrowserFailure("profile-missing")
    denied.add(entry.handle)
    previewRegistry.revoke(entry.handle)
    try { manifest.tombstone(entry.handle, deletionId) }
    finally { activeGuests.remove(entry.handle); guestOwners.remove(entry.handle); guestSessions.remove(entry.handle); close(entry.name) }
    if (entry.deleted) return CompletableFuture.completedFuture(mapOf("state" to "deleted", "deletionId" to deletionId))
    val pending = mapOf("state" to "pending-restart", "deletionId" to deletionId)
    owned.remove(entry.handle)
    val profile = loaded.remove(entry.handle) ?: return CompletableFuture.completedFuture(pending)
    return WebViewFolder(profile).empty().thenApply { pending }
  }

  /** Whatever became of its folder, a profile that was once set up here can be used: `ensure`. */
  fun list(deploymentId: String, runnerId: String): List<Map<String, Any>> =
    manifest.inventory(deploymentId, runnerId)
      .filter { it.deletionId != null || it.initialized }
      .map { entry ->
        if (entry.deletionId == null) mapOf("phase" to "ready", "binding" to entry.binding.fields())
        else mapOf("phase" to "deleted", "binding" to entry.binding.fields(), "deletionId" to entry.deletionId, "erasure" to if (entry.deleted) "deleted" else "pending-restart")
      }

  fun guestActive(handle: String) = activeGuests.contains(handle)
  fun endGuest(handle: String, close: (String) -> Unit): CompletableFuture<Map<String, String>> {
    val entry = manifest.byHandle(handle)
    if (!entry.guest) throw BrowserFailure("forbidden")
    return erase(entry.binding, entry.deletionId!!, close)
  }

}

private class WebViewFolder(private val profile: Profile) : ProfileFolder {
  private val address = "https://phone-browser.invalid"
  private val name = "__Host-opensteer_profile="

  override fun marker(): String? = profile.cookieManager.getCookie(address)
    ?.split(';')?.map { it.trim() }?.find { it.startsWith(name) }?.removePrefix(name)

  override fun mark(handle: String, done: (Boolean) -> Unit) =
    profile.cookieManager.setCookie(address, "$name$handle; Path=/; Secure; HttpOnly; SameSite=Strict") { done(it) }

  override fun flush() = profile.cookieManager.flush()

  override fun empty(): CompletableFuture<Unit> {
    val result = CompletableFuture<Unit>()
    val emptied = Runnable {
      try { flush(); result.complete(Unit) }
      catch (_: Throwable) { result.completeExceptionally(BrowserFailure("profile-clear-failed")) }
    }
    // Clear the profile's network cache too, without clearing unrelated WebViews.
    if (WebViewFeature.isFeatureSupported(WebViewFeature.DELETE_BROWSING_DATA)) {
      WebStorageCompat.deleteBrowsingData(profile.webStorage, emptied)
    } else {
      profile.webStorage.deleteAllData()
      profile.cookieManager.removeAllCookies { emptied.run() }
    }
    return result
  }
}

internal object BrowserStartup {
  var providerVersion: String? = null
  var reason: String? = "not-initialized"
  var profiles: NativeProfiles? = null
  var proof: SelfTestProof? = null
  var firstViewCreated = false
  fun start(context: Context) {
    BrowserDebugging.configure(context)
    try {
      val provider = WebViewCompat.getCurrentWebViewPackage(context)
      providerVersion = provider?.versionName
      if (Build.VERSION.SDK_INT < 26 || (providerVersion?.substringBefore('.')?.toIntOrNull() ?: 0) < 133 || !WebViewFeature.isFeatureSupported(WebViewFeature.MULTI_PROFILE)) {
        reason = "unsupported-webview"
        return
      }
      profiles = NativeProfiles(context)
      val app = context.packageManager.getPackageInfo(context.packageName, 0)
      proof = SelfTestProof(java.io.File(context.noBackupFilesDir, "phone-browser/self-test"),
        listOf(app.lastUpdateTime, provider?.packageName, providerVersion, provider?.lastUpdateTime, Build.FINGERPRINT).joinToString("\n"))
      val abandoned = java.io.File(context.noBackupFilesDir,"phone-browser/files")
      if (abandoned.exists() && !abandoned.deleteRecursively()) throw BrowserFailure("file-cleanup-failed")
      reason = null
    } catch (error: BrowserFailure) { reason = error.reason }
    catch (error: Exception) { reason = "profile-unavailable" }
    finally { if (profiles != null) try { BrowserDebugging.set(false) } catch (_: Exception) { } }
  }
}

class PhoneBrowserStartupProvider : ContentProvider() {
  override fun onCreate(): Boolean { context?.let(BrowserStartup::start); return true }
  override fun query(uri: Uri, projection: Array<out String>?, selection: String?, selectionArgs: Array<out String>?, sortOrder: String?): Cursor? = null
  override fun getType(uri: Uri): String? = null
  override fun insert(uri: Uri, values: ContentValues?): Uri? = null
  override fun delete(uri: Uri, selection: String?, selectionArgs: Array<out String>?): Int = 0
  override fun update(uri: Uri, values: ContentValues?, selection: String?, selectionArgs: Array<out String>?): Int = 0
}
