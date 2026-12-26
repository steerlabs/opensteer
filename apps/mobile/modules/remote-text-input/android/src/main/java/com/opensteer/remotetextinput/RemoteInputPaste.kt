package com.opensteer.remotetextinput

/**
 * What one paste carries of the clipboard. What does not fit is left out alone: a large picture
 * never takes the text copied with it along.
 */
internal class RemoteInputPaste {
  val items = mutableListOf<Pair<String, ByteArray>>()
  private var total = 0
  fun add(type: String, bytes: ByteArray) {
    if (items.size >= MAX_ITEMS || bytes.size > MAX_BYTES - total) return
    total += bytes.size
    items.add(type to bytes)
  }
  companion object {
    const val MAX_BYTES = 16 * 1024 * 1024
    const val MAX_ITEMS = 16
  }
}
