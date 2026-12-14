package com.opensteer.display

import kotlin.math.ceil
import kotlin.math.max
import kotlin.math.min

internal fun zoomedViewLongSide(pixels: Int, zoomScale: Double): Int {
  val zoom = if (zoomScale.isFinite()) max(1.0, zoomScale) else 1.0
  return ceil(min(4096.0, pixels * zoom)).toInt()
}
