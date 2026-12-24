/// A page's background as the interface reads it, `#rrggbb` in sRGB.
public enum PageColor {
  /// Null for a colour that is not opaque: something else shows through it.
  public static func hex(red: Double, green: Double, blue: Double, alpha: Double) -> String? {
    guard alpha >= 0.999, red.isFinite, green.isFinite, blue.isFinite else { return nil }
    let digits = [red, green, blue].map { part in
      let byte = String(Int((min(1, max(0, part)) * 255).rounded()), radix: 16)
      return byte.count == 1 ? "0" + byte : byte
    }
    return "#" + digits.joined()
  }
}
