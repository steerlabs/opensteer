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
  @Test fun navigationAllowsExactAboutBlankWhileDownloadUrlValidationStaysHttpHttpsOnly() {
    assertEquals("about:blank", BrowserUrlPolicy.validateNavigationTarget("about:blank"))
    assertEquals("https://example.test/page", BrowserUrlPolicy.validateNavigationTarget("https://example.test/page"))
    assertEquals("http://example.test/page", BrowserUrlPolicy.validateNavigationTarget("http://example.test/page"))
    assertThrows(BrowserFailure::class.java) { BrowserUrlPolicy.validateNavigationTarget("about:blank?x=1") }
    assertThrows(BrowserFailure::class.java) { BrowserUrlPolicy.validateNavigationTarget("about:srcdoc") }
    assertThrows(BrowserFailure::class.java) { BrowserUrlPolicy.validateNavigationTarget("javascript:alert(1)") }
    assertThrows(BrowserFailure::class.java) { BrowserUrlPolicy.validateNavigationTarget("file:///etc/passwd") }
    // Downloads (validateBrowserUrl -> validateHttpUrl) MUST remain strictly HTTP/HTTPS-only.
    assertThrows(BrowserFailure::class.java) { BrowserUrlPolicy.validateHttpUrl("about:blank") }
    assertEquals("https://example.test/file.pdf", BrowserUrlPolicy.validateHttpUrl("https://example.test/file.pdf"))
  }
}
