package com.opensteer.phonebrowser

import kotlin.math.max
import kotlin.math.roundToLong

/**
 * What a page's geometry revision follows: its size, zoom and keyboard. Scrolling, and the visual
 * viewport sliding over the layout viewport as it scrolls, move the page under unchanged
 * coordinates, as on the Mac and iPhone, so they are reported but not counted.
 */
internal object PageGeometry {
  fun native(width: Int, height: Int, scale: Float, keyboard: Int): List<Number> = listOf(width, height, scale, keyboard)
  /** The renderer's `[width, height, scale, offsetX, offsetY, scrollX, scrollY]`, without what scrolling moves. */
  fun renderer(observed: List<Double>): List<Double> = observed.take(3)
}

/**
 * What a page paints behind itself: its body's background over its root's over WebView's own white,
 * as WebKit counts it. The page draws it on one pixel, so any colour CSS can write reads back as
 * plain sRGB.
 */
internal object PageColor {
  const val script = "(()=>{const ink=document.createElement('canvas').getContext('2d');for(const color of ['#fff',...[document.documentElement,document.body].map(node=>node?getComputedStyle(node).backgroundColor:'transparent')]){ink.fillStyle=color;ink.fillRect(0,0,1,1)}return [...ink.getImageData(0,0,1,1).data].slice(0,3)})()"

  /**
   * Has the page say `color` on its [bridge], a moment after its root or body is given another class,
   * style or attribute, or a stylesheet in its head comes, goes, changes or finishes loading, as a
   * site's own dark mode does it, and as a fade between two colours ends. A page that changes nothing
   * there runs none of this.
   */
  fun watch(bridge: String) = "(()=>{const channel=window[$bridge];const root=document.documentElement;let due=0;const say=()=>{due||=setTimeout(()=>{due=0;channel.postMessage('color')},100)};const observer=new MutationObserver(()=>{look();say()});const look=()=>{observer.disconnect();observer.observe(root,{attributes:true,childList:true});if(document.head)observer.observe(document.head,{attributes:true,characterData:true,childList:true,subtree:true});if(document.body)observer.observe(document.body,{attributes:true})};look();addEventListener('transitionend',(event)=>{if(event.target===root||event.target===document.body)say()},{capture:true,passive:true});document.addEventListener('load',(event)=>{if(event.target.localName==='link')say()},{capture:true,passive:true})})()"

  private val answer = Regex("""^\[(\d{1,3}),(\d{1,3}),(\d{1,3})]$""")

  /** `#rrggbb`, or null where the page gave no colour. */
  fun of(value: String?): String? {
    val parts = answer.find(value ?: return null)?.groupValues?.drop(1)?.map(String::toInt) ?: return null
    return if (parts.all { it <= 255 }) parts.joinToString("", "#") { "%02x".format(java.util.Locale.ROOT, it) } else null
  }
}

/** Where a presented page is scrolled, in the host's density-independent units, as `onPageScroll` sends it. */
internal data class PageScroll(val y: Double, val end: Double, val person: Boolean) {
  fun same(other: PageScroll?) = other != null && other.person == person && y.roundToLong() == other.y.roundToLong() && end.roundToLong() == other.end.roundToLong()
  companion object {
    fun of(scrollY: Int, contentHeight: Double, viewHeight: Int, density: Float, person: Boolean): PageScroll {
      val unit = density.toDouble().coerceAtLeast(0.01)
      return PageScroll(scrollY / unit, max(0.0, contentHeight - viewHeight) / unit, person)
    }
  }
}

/**
 * Whether the person is moving the page: a finger on it, or the fling it left still carrying it.
 * A fling's frames follow each other closely; a pause longer than [settle] ends it, so a later
 * scroll by an agent or the page itself is not the person's.
 */
internal class PersonScroll(private val settle: Long = 100) {
  var touching = false
    private set
  private var carrying = false
  private var last = 0L
  fun touched(down: Boolean, now: Long) {
    if (down) { touching = true; carrying = false }
    else if (touching) { touching = false; carrying = true; last = now }
  }
  fun moved(now: Long): Boolean {
    if (touching) { last = now; return true }
    if (carrying && now - last <= settle) { last = now; return true }
    carrying = false
    return false
  }
  fun clear() { touching = false; carrying = false }
}

/**
 * Whether a presented page takes its host's new size. It follows the host turning or growing; a
 * host the keyboard shortens for a moment, and a size an agent chose, are left as they are.
 */
internal object PageFollow {
  fun follows(before: Pair<Int, Int>?, after: Pair<Int, Int>): Boolean =
    before != null && after.first > 0 && after.second > 0 && before != after && (after.first != before.first || after.second > before.second)
}
