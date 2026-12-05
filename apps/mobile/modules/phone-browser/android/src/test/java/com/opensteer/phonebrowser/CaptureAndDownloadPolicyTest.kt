package com.opensteer.phonebrowser

import org.junit.Assert.*
import org.junit.Test

class CaptureAndDownloadPolicyTest {
  @Test fun agentCapturesKeepTheWebViewsPixelsWithinBounds() {
    assertEquals(1080 to 2160,CaptureRaster.size(1080.0,2160.0))
    assertThrows(BrowserFailure::class.java) { CaptureRaster.size(15360.0,8640.0) }
    assertThrows(BrowserFailure::class.java) { CaptureRaster.size(Double.NaN,8.0) }
  }
  @Test fun downloadRefetchesCannotAddProfileCookiesToAnotherOrigin() {
    assertTrue(DownloadCookies.maySend("https://bank.example/page","https://bank.example/file"))
    assertTrue(DownloadCookies.maySend("https://bank.example:443/page","https://bank.example/file"))
    assertFalse(DownloadCookies.maySend("https://other.example/page","https://bank.example/file"))
    assertFalse(DownloadCookies.maySend("http://bank.example/page","https://bank.example/file"))
    assertFalse(DownloadCookies.maySend("https://bank.example:444/page","https://bank.example/file"))
    assertFalse(DownloadCookies.maySend("about:blank","https://bank.example/file"))
  }
}
