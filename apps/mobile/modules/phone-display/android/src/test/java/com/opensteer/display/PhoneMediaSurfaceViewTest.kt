package com.opensteer.display

import org.junit.Assert.assertEquals
import org.junit.Test

class PhoneMediaSurfaceViewTest {
  @Test fun reportsMagnifiedPixelsUpToTheMediaLimit() {
    assertEquals(750, zoomedViewLongSide(750, 1.0))
    assertEquals(2250, zoomedViewLongSide(750, 3.0))
    assertEquals(750, zoomedViewLongSide(750, 0.5))
    assertEquals(750, zoomedViewLongSide(750, Double.NaN))
    assertEquals(4096, zoomedViewLongSide(1200, 4.0))
  }
}
