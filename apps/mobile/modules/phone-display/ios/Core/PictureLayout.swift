import CoreGraphics
import Foundation

/// Where a picture of a page sits in its view, laid out like the shared browser presentation.
struct PictureLayout: Equatable {
  /// The raster on screen; an empty one has no place.
  var width: Int
  var height: Int
  /// The page region the raster shows, laid out with aspect-fit.
  var regionWidth: Double
  var regionHeight: Double
  /// A cropped capture keeps native size rather than growing past it.
  var upscale: Bool
  /// The radius of a corner where the picture floats free of the view.
  var cornerRadius: Double
  private let pinToTop: Bool

  init(width: Int, height: Int, config: MediaConfigBody? = nil, upscale: Bool, cornerRadius: Double,
       browserPage: Bool = false) {
    self.width = width
    self.height = height
    self.cornerRadius = cornerRadius
    if let config, let crop = config.crop,
       crop.width != config.viewportWidth || crop.height != config.viewportHeight {
      regionWidth = crop.width
      regionHeight = crop.height
      self.upscale = false
      pinToTop = false
    } else {
      pinToTop = browserPage
      if let config, config.displayWindow != true,
         config.viewportWidth.isFinite, config.viewportWidth > 0,
         config.viewportHeight.isFinite, config.viewportHeight > 0 {
        regionWidth = config.viewportWidth
        regionHeight = config.viewportHeight
      } else {
        regionWidth = Double(width)
        regionHeight = Double(height)
      }
      self.upscale = upscale
    }
  }

  static func viewLongSide(pixels: Double, zoomScale: Double) -> Int {
    let zoom = zoomScale.isFinite ? max(1, zoomScale) : 1
    return Int(ceil(min(4096, pixels * zoom)))
  }

  /// A browser page shares the top edge with its card through a resize. Other views stay centred.
  func rect(in size: CGSize) -> CGRect? {
    let values = [Double(size.width), Double(size.height), Double(width), Double(height), regionWidth, regionHeight]
    guard values.allSatisfy({ $0.isFinite && $0 > 0 }) else { return nil }
    let scale = min(upscale ? .infinity : 1, Double(size.width) / regionWidth, Double(size.height) / regionHeight)
    let fitted = CGSize(width: regionWidth * scale, height: regionHeight * scale)
    return CGRect(x: (size.width - fitted.width) / 2, y: pinToTop ? 0 : (size.height - fitted.height) / 2,
                  width: fitted.width, height: fitted.height)
  }

  /// Mirrors browserFrameCornerRadii: centred, the picture's corners are round
  /// only while it is inset on both axes; one that meets an edge joins it square.
  func radius(in size: CGSize) -> Double {
    guard let rect = rect(in: size), rect.minX >= 1, rect.minY >= 1 else { return 0 }
    return cornerRadius
  }
}
