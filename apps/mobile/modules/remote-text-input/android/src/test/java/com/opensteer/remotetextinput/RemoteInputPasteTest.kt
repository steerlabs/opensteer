package com.opensteer.remotetextinput

import org.junit.Assert.assertEquals
import org.junit.Test

class RemoteInputPasteTest {
  @Test fun aPictureTooLargeToPasteLeavesTheTextCopiedWithIt() {
    val paste = RemoteInputPaste()
    paste.add("text/plain", "before".toByteArray())
    paste.add("image/png", ByteArray(RemoteInputPaste.MAX_BYTES))
    paste.add("text/html", "<b>after</b>".toByteArray())
    assertEquals(listOf("text/plain", "text/html"), paste.items.map { it.first })
  }

  @Test fun aPasteHoldsNoMoreThanItsItemsAndBytes() {
    val paste = RemoteInputPaste()
    paste.add("image/png", ByteArray(RemoteInputPaste.MAX_BYTES))
    paste.add("text/plain", ByteArray(1))
    assertEquals(1, paste.items.size)
    val many = RemoteInputPaste()
    repeat(RemoteInputPaste.MAX_ITEMS + 1) { many.add("text/plain", ByteArray(1)) }
    assertEquals(RemoteInputPaste.MAX_ITEMS, many.items.size)
  }
}
