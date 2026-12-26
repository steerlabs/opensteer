package phone

import (
	"bytes"
	"image"
	"image/jpeg"
	"image/png"
	"math"

	"github.com/steerlabs/opensteer/iphone-bridge/internal/wire"
	"golang.org/x/image/draw"
)

type Geometry struct {
	Width           int    `json:"width"`
	Height          int    `json:"height"`
	CaptureWidth    int    `json:"captureWidth"`
	CaptureHeight   int    `json:"captureHeight"`
	DisplayID       uint64 `json:"displayId"`
	DisplayUniqueID string `json:"-"`
	Rotation        *int   `json:"rotation"`
}

func encodeScreenshot(data []byte) ([]byte, Geometry, error) {
	var g Geometry
	if len(data) == 0 || len(data) > 32<<20 {
		return nil, g, wire.Fail(wire.NativeLimit)
	}
	cfg, err := png.DecodeConfig(bytes.NewReader(data))
	if err != nil || cfg.Width < 2 || cfg.Height < 2 || int64(cfg.Width)*int64(cfg.Height) > 32000000 {
		return nil, g, wire.Fail(wire.NativeLimit)
	}
	source, err := png.Decode(bytes.NewReader(data))
	if err != nil {
		return nil, g, wire.Fail(wire.NativeServiceFailed)
	}
	return encodeScreenImage(source, cfg.Width, cfg.Height)
}
func matchingAspect(w, h, otherW, otherH float64) bool {
	return w > 0 && h > 0 && otherW > 0 && otherH > 0 && math.Abs((w/h)/(otherW/otherH)-1) < 0.02
}
func frameImage(frame *MediaFrame) (*image.RGBA, error) {
	w, h := frame.Width, frame.Height
	if len(frame.RGBA) != w*h*4 {
		return nil, wire.Fail(wire.NativeServiceFailed)
	}
	return &image.RGBA{Pix: frame.RGBA, Stride: w * 4, Rect: image.Rect(0, 0, w, h)}, nil
}
func encodeMediaScreenshot(frame *MediaFrame) ([]byte, Geometry, error) {
	source, err := frameImage(frame)
	if err != nil {
		return nil, Geometry{}, err
	}
	return encodeScreenImage(source, frame.Width, frame.Height)
}

// deliveredGeometry is the size a capture is delivered in. An observation without a
// screenshot reports the same one, so its targets sit where the picture would show them.
func deliveredGeometry(captureWidth, captureHeight int) Geometry {
	scale := math.Min(1, math.Min(1440/float64(max(captureWidth, captureHeight)), math.Sqrt(1150000/float64(captureWidth*captureHeight))))
	return Geometry{
		Width: max(2, int(float64(captureWidth)*scale)), Height: max(2, int(float64(captureHeight)*scale)),
		CaptureWidth: captureWidth, CaptureHeight: captureHeight,
	}
}
func encodeScreenImage(source image.Image, captureWidth, captureHeight int) ([]byte, Geometry, error) {
	g := deliveredGeometry(captureWidth, captureHeight)
	for range 8 {
		output, ok := source.(*image.RGBA)
		if !ok || g.Width != captureWidth || g.Height != captureHeight {
			output = image.NewRGBA(image.Rect(0, 0, g.Width, g.Height))
			draw.BiLinear.Scale(output, output.Bounds(), source, source.Bounds(), draw.Src, nil)
		}
		for _, quality := range []int{80, 65, 50, 35} {
			var b bytes.Buffer
			if err := jpeg.Encode(&b, output, &jpeg.Options{Quality: quality}); err != nil {
				return nil, Geometry{}, wire.Fail(wire.NativeServiceFailed)
			}
			if (b.Len()+2)/3*4 <= 600000 {
				return b.Bytes(), g, nil
			}
		}
		// Only a screen of per-pixel noise gets here.
		g.Width = max(2, g.Width*3/4)
		g.Height = max(2, g.Height*3/4)
	}
	return nil, Geometry{}, wire.Fail(wire.NativeLimit)
}
func (g Geometry) Normalize(p wire.Point) (wire.Point, error) {
	if g.Rotation == nil || g.Width < 2 || g.Height < 2 {
		return wire.Point{}, wire.Fail(wire.GeometryUnavailable)
	}
	if !finite(p.X) || !finite(p.Y) || p.X < 0 || p.Y < 0 || p.X > float64(g.Width-1) || p.Y > float64(g.Height-1) {
		return wire.Point{}, wire.Fail(wire.StaleObservation)
	}

	x, y := p.X/float64(g.Width-1), p.Y/float64(g.Height-1)
	var transform affine
	switch *g.Rotation {
	case 0:
		transform = affine{A: 1, D: 1}
	case 90:
		transform = affine{C: 1, B: -1, TY: 1}
	case 180:
		transform = affine{A: -1, D: -1, TX: 1, TY: 1}
	case 270:
		transform = affine{C: -1, B: 1, TX: 1}
	default:
		return wire.Point{}, wire.Fail(wire.GeometryUnavailable)
	}
	return transform.point(wire.Point{X: x, Y: y})
}
func finite(f float64) bool { return !math.IsInf(f, 0) && !math.IsNaN(f) }

type affine struct{ A, B, C, D, TX, TY float64 }

func (t affine) point(p wire.Point) (wire.Point, error) {
	x, y := t.A*p.X+t.C*p.Y+t.TX, t.B*p.X+t.D*p.Y+t.TY
	if !finite(x) || !finite(y) {
		return wire.Point{}, wire.Fail(wire.GeometryUnavailable)
	}
	return wire.Point{X: x, Y: y}, nil
}
