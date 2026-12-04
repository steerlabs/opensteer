package com.opensteer.phonebrowser

import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class MediaProducerTest {
  private fun geometry(revision: Long = 1, width: Int = 1080, height: Int = 2340) =
    MediaProducerGeometry.of(412, 892, width, height, 2.625, revision)

  private fun picture(byte: Int, revision: Long = 1, width: Int = 1080, height: Int = 2340) =
    MediaProducerPicture(byteArrayOf(0xff.toByte(), 0xd8.toByte(), byte.toByte(), 0xff.toByte(), 0xd9.toByte()), geometry(revision, width, height))

  private fun frames(records: List<MediaProducerRecord>) = records.filterIsInstance<MediaProducerRecord.Frame>()

  private fun producer(generation: Int = 1) = MediaProducer(7, generation, 2560, 60)

  @Test
  fun theFirstPictureIsTakenAtOnceAndSentAfterOpenAndConfig() {
    val producer = producer(3)
    assertEquals(listOf(MediaProducerRecord.Open), producer.start(100))
    assertEquals(100L, producer.captureDueAtMs())
    assertTrue(producer.beginCapture(100))
    assertFalse("One picture at a time", producer.beginCapture(100))
    val records = producer.captured(picture(1), 130)
    val epoch = (3L shl 16) or 1L
    assertEquals(MediaProducerRecord.Config(epoch, geometry()), records.first())
    assertEquals(listOf(1L), frames(records).map { it.sequence })
    assertEquals(epoch, frames(records).single().epoch)
    assertEquals(130_000L, frames(records).single().ptsMicros)
    assertFalse(producer.owed)
  }

  @Test
  fun holdsTheNextPictureUntilTheHostAcknowledgesOrOneSecondPasses() {
    val producer = producer()
    producer.start(0)
    assertTrue(producer.beginCapture(0))
    producer.captured(picture(1), 0)
    assertEquals("One picture in flight, as the CDP driver holds its screencast", 1_000L, producer.captureDueAtMs())
    assertFalse(producer.beginCapture(500))
    producer.acknowledged(producer.epoch, 0)
    assertEquals("An older acknowledgement frees nothing", 1_000L, producer.captureDueAtMs())
    producer.acknowledged(producer.epoch, 1)
    assertEquals("Eight pictures a second at most", 125L, producer.captureDueAtMs())
    assertTrue(producer.beginCapture(125))
    assertEquals(listOf(2L), frames(producer.captured(picture(2), 125)).map { it.sequence })
    assertFalse(producer.beginCapture(900))
    assertTrue("A lost acknowledgement never stalls the stream", producer.beginCapture(1_125))
  }

  @Test
  fun anUnchangedPageIsNotSentAgainAndIsLookedAtLessOften() {
    val producer = producer()
    producer.start(0)
    producer.beginCapture(0)
    producer.captured(picture(1), 0)
    producer.acknowledged(producer.epoch, 1)
    var now = 125L
    val delays = mutableListOf<Long>()
    repeat(4) {
      assertTrue(producer.beginCapture(now))
      assertEquals(emptyList<MediaProducerRecord>(), producer.captured(picture(1), now))
      val due = producer.captureDueAtMs()!!
      delays.add(due - now)
      now = due
    }
    assertEquals(listOf(250L, 500L, 1_000L, 1_000L), delays)
    assertTrue(producer.beginCapture(now))
    assertEquals(listOf(2L), frames(producer.captured(picture(2), now)).map { it.sequence })
    assertEquals("A changed page is followed again, once acknowledged", now + 1_000, producer.captureDueAtMs())
  }

  @Test
  fun aKeyframeRequestResendsTheLastPictureAsTheNextSequence() {
    val producer = producer()
    producer.start(0)
    producer.beginCapture(0)
    producer.captured(picture(1), 0)
    val records = producer.keyRequested(producer.epoch, 10)
    assertEquals("No CONFIG: this epoch has one", 1, records.size)
    assertEquals(listOf(2L), frames(records).map { it.sequence })
    assertArrayEquals(picture(1).jpeg, frames(records).single().picture.jpeg)
    assertFalse(producer.owed)
  }

  @Test
  fun theLinkReopeningSendsOpenAndConfigBeforeTheKeyframe() {
    val producer = producer()
    producer.start(0)
    producer.beginCapture(0)
    producer.captured(picture(1), 0)
    val records = producer.keyRequested(0, 10)
    assertEquals(listOf(MediaProducerRecord.Open, MediaProducerRecord.Config(producer.epoch, geometry())), records.take(2))
    assertEquals(listOf(2L), frames(records).map { it.sequence })
    assertEquals("Credit restarts with the re-sent picture", 1_010L, producer.captureDueAtMs())
  }

  @Test
  fun aKeyframeRequestWithNothingCurrentTakesAPictureAtOnce() {
    val producer = producer()
    producer.start(0)
    assertEquals("Nothing to re-send yet", listOf(MediaProducerRecord.Open), producer.keyRequested(0, 5))
    assertEquals(5L, producer.captureDueAtMs())
    producer.beginCapture(5)
    producer.captured(picture(1), 5)
    producer.geometryChanged(20)
    assertTrue(producer.owed)
    assertEquals("A stale picture is never re-sent", emptyList<MediaProducerRecord>(), producer.keyRequested(producer.epoch, 30))
    assertEquals("Taken at once, whatever is in flight", 30L, producer.captureDueAtMs())
  }

  @Test
  fun aNewGeometryStartsANewEpochWithItsOwnConfig() {
    val producer = producer(2)
    producer.start(0)
    producer.beginCapture(0)
    producer.captured(picture(1), 0)
    val first = producer.epoch
    producer.geometryChanged(50)
    assertTrue(producer.beginCapture(50))
    val records = producer.captured(picture(1, 2, 2340, 1080), 60)
    assertEquals(first + 1, producer.epoch)
    assertEquals(MediaProducerRecord.Config(first + 1, geometry(2, 2340, 1080)), records.first())
    assertEquals("A new epoch starts its sequence again", listOf(1L), frames(records).map { it.sequence })
  }

  @Test
  fun rateChangesTheFrameRateAndTakesAPictureAtTheNewSize() {
    val producer = producer()
    producer.start(0)
    producer.beginCapture(0)
    producer.captured(picture(1), 0)
    producer.acknowledged(producer.epoch, 1)
    producer.rated(0, 2, 10)
    assertEquals("The interval of the picture already taken stands", 125L, producer.captureDueAtMs())
    producer.beginCapture(125)
    assertEquals(emptyList<MediaProducerRecord>(), producer.captured(picture(1), 125))
    producer.rated(1280, 0, 200)
    assertEquals(1280, producer.captureLongSide)
    assertEquals(200L, producer.captureDueAtMs())
    producer.beginCapture(200)
    assertEquals("The smaller picture is sent", 1, frames(producer.captured(picture(1, 1, 540, 1170), 210)).size)
    assertEquals("Held for its acknowledgement", 1_210L, producer.captureDueAtMs())
    assertEquals("and is the one re-sent", 1, producer.keyRequested(producer.epoch, 220).size)
  }

  @Test
  fun aFailedPictureThatIsOwedIsTakenAgainSoon() {
    val producer = producer()
    producer.start(0)
    producer.beginCapture(0)
    assertEquals(emptyList<MediaProducerRecord>(), producer.captured(null, 40))
    assertEquals(290L, producer.captureDueAtMs())
    assertTrue(producer.owed)
  }

  @Test
  fun endingTellsTheHostOnlyWithAReasonAndDropsLatePictures() {
    val producer = producer()
    producer.start(0)
    producer.beginCapture(0)
    assertEquals(listOf(MediaProducerRecord.Close("tab-closed")), producer.end("tab-closed"))
    assertEquals(emptyList<MediaProducerRecord>(), producer.end("tab-closed"))
    assertEquals(emptyList<MediaProducerRecord>(), producer.captured(picture(1), 10))
    assertNull(producer.captureDueAtMs())
    assertEquals("The Host's own stop is not answered", emptyList<MediaProducerRecord>(), MediaProducer(8, 1, 2560, 60).end(null))
  }

  @Test
  fun generationsStayWithinTheirSixteenBits() {
    assertEquals((1L shl 16) or 1L, MediaProducer(1, 0, 2560, 60).epoch)
    assertEquals(0xffff_0001L, MediaProducer(1, 0x1_0000, 2560, 60).epoch)
    assertEquals(2.621, MediaProducerGeometry.of(1, 1, 1, 1, 2.6213592, 0).deviceScaleFactor, 0.0)
    assertEquals("The Host admits a scale up to 16", 16.0, MediaProducerGeometry.of(1, 1, 1, 1, 40.0, 0).deviceScaleFactor, 0.0)
  }
}
