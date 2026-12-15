//go:build darwin && cgo

package media

import (
	"bytes"
	"context"
	"encoding/hex"
	"errors"
	"image"
	"image/color"
	"image/draw"
	"image/jpeg"
	"net"
	"strings"
	"testing"
	"time"

	"golang.org/x/image/font"
	"golang.org/x/image/font/gofont/goregular"
	"golang.org/x/image/font/opentype"
	"golang.org/x/image/math/fixed"
)

const syntheticText = "OPENSTEER MEDIA TEST"

func renderAndDecodeTestPicture(t *testing.T) decodedPicture {
	t.Helper()
	fontFile, err := opentype.Parse(goregular.TTF)
	if err != nil {
		t.Fatal(err)
	}
	face, err := opentype.NewFace(fontFile, &opentype.FaceOptions{Size: 44, DPI: 72, Hinting: font.HintingFull})
	if err != nil {
		t.Fatal(err)
	}
	defer face.Close()
	const width, height = 640, 360
	picture := image.NewRGBA(image.Rect(0, 0, width, height))
	draw.Draw(picture, picture.Bounds(), image.White, image.Point{}, draw.Src)
	writer := font.Drawer{Dst: picture, Src: image.NewUniform(color.Black), Face: face, Dot: fixed.P(30, 100)}
	writer.DrawString(syntheticText)

	encoder := &vtEncoder{}
	defer encoder.close()
	encoded, err := encoder.encode(decodedPicture{rgba: picture.Pix, width: width, height: height}, width, height, 30, 0, true)
	if err != nil {
		t.Fatal(err)
	}
	nals := annexNALs(encoded.annexB)
	if len(nals) < 3 || nals[0][0]&31 != 7 || nals[1][0]&31 != 8 || !encoded.key ||
		encoded.codec != "avc1."+hex.EncodeToString(nals[0][1:4]) {
		t.Fatal("missing SPS/PPS, key flag or SPS-derived codec")
	}
	second, err := encoder.encode(decodedPicture{rgba: picture.Pix, width: width, height: height}, width, height, 30, 33333, false)
	if err != nil || second.key || second.codec != "" {
		t.Fatalf("second frame should be a delta: key=%v codec=%q err=%v", second.key, second.codec, err)
	}
	// Verify low-latency encoder does not emit unrequested periodic 2 s IDRs (skip on VM fallback).
	if encoder.lowLatency() {
		later, err := encoder.encode(decodedPicture{rgba: picture.Pix, width: width, height: height}, width, height, 30, 3_000_000, false)
		if err != nil || later.key {
			t.Fatalf("frame at 3s should stay a delta on low-latency rate control: key=%v err=%v", later.key, err)
		}
	}
	forced, err := encoder.encode(decodedPicture{rgba: picture.Pix, width: width, height: height}, width, height, 30, 3_033_333, true)
	if err != nil || !forced.key || forced.codec != encoded.codec {
		t.Fatalf("forced frame was not an IDR: key=%v codec=%q err=%v", forced.key, forced.codec, err)
	}

	decoder := &vtDecoder{}
	defer decoder.close()
	decoded, err := decoder.decode(accessUnit{annexB: encoded.annexB, key: true}, "avc")
	if err != nil || decoded.width != width || decoded.height != height || decoded.surface == nil || len(decoded.rgba) != 0 {
		t.Fatalf("expected GPU surface decode %dx%d: %+v, err=%v", width, height, decoded, err)
	}
	defer decoded.release()
	// Exercise GPU-to-GPU scaled re-encode directly from the decoded NV12 surface.
	scaledEncoder := &vtEncoder{}
	defer scaledEncoder.close()
	reencoded, err := scaledEncoder.encode(decoded, 320, 180, 30, 0, true)
	if err != nil || !reencoded.key || reencoded.codec == "" {
		t.Fatalf("GPU surface scaled encode failed: %+v, err=%v", reencoded, err)
	}
	next, err := decoder.decode(accessUnit{annexB: second.annexB}, "avc")
	if err != nil {
		t.Fatal(err)
	}
	next.release()
	rgba, err := decoded.materializeRGBA(width, height)
	if err != nil || len(rgba) != width*height*4 {
		t.Fatalf("materializeRGBA failed: len=%d err=%v", len(rgba), err)
	}
	return decodedPicture{rgba: rgba, width: width, height: height}
}

func TestVideoToolboxEncodeDecodeJPEG(t *testing.T) {
	decoded := renderAndDecodeTestPicture(t)
	jpg, err := snapshotJPEG(decoded)
	if err != nil {
		t.Fatal(err)
	}
	if cfg, err := jpeg.DecodeConfig(bytes.NewReader(jpg)); err != nil || cfg.Width != decoded.width || cfg.Height != decoded.height {
		t.Fatalf("wrong JPEG size: %+v, %v", cfg, err)
	}
}

func TestVisionRecognizesSyntheticText(t *testing.T) {
	decoded := renderAndDecodeTestPicture(t)
	jpg, err := snapshotJPEG(decoded)
	if err != nil {
		t.Fatal(err)
	}
	width, height := decoded.width, decoded.height
	for _, fn := range []struct {
		name string
		run  func() ([]OCRBox, error)
	}{
		{"RGBA", func() ([]OCRBox, error) { return RecognizeTextRGBA(context.Background(), decoded.rgba, width, height) }},
		{"JPEG", func() ([]OCRBox, error) { return RecognizeTextJPEG(context.Background(), jpg) }},
	} {
		t.Run(fn.name, func(t *testing.T) {
			boxes, err := fn.run()
			if err != nil {
				t.Fatal(err)
			}
			for _, box := range boxes {
				if strings.EqualFold(box.Text, syntheticText) && box.Confidence >= .50 &&
					box.X >= 20 && box.X < 50 && box.Y > 45 && box.Y < 100 &&
					box.Width > 300 && box.X+box.Width <= float64(width) && box.Height > 15 {
					return
				}
			}
			t.Fatal("synthetic text missing or reported outside expected pixel bounds")
		})
	}
}

func TestVisionHonorsCancellation(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if _, err := RecognizeTextRGBA(ctx, []byte{0, 0, 0, 255}, 1, 1); !errors.Is(err, context.Canceled) {
		t.Fatalf("got %v, want canceled", err)
	}
}

func snapshotJPEG(picture decodedPicture) ([]byte, error) {
	img := &image.RGBA{Pix: picture.rgba, Stride: picture.width * 4, Rect: image.Rect(0, 0, picture.width, picture.height)}
	var out bytes.Buffer
	if err := jpeg.Encode(&out, img, &jpeg.Options{Quality: 82}); err != nil {
		return nil, err
	}
	return out.Bytes(), nil
}

// Exercise the no-viewer path with real H.264, loopback RTP and Apple's
// decoder. Only service negotiation is simulated. No phone is contacted.
func TestVideoToolboxSnapshotWithoutViewer(t *testing.T) {
	transport := loopbackTransport{}
	sender, err := transport.ListenUDP(0)
	if err != nil {
		t.Fatal(err)
	}
	defer sender.Close()
	svc := &stubDisplayService{
		port:    uint16(sender.LocalAddr().(*net.UDPAddr).Port),
		started: make(chan negotiatedSession, 1), stopped: make(chan []uint32, 1),
	}
	p, err := NewPipeline(PipelineConfig{SnapshotOnly: true, DisplayID: 2, Rotation: 90}, transport, svc)
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	if path, err := p.Start(ctx); err != nil || path != "" {
		t.Fatalf("private capture startup: %q, %v", path, err)
	}
	t.Cleanup(func() { _ = p.Stop(context.Background()) })
	started := receiveTestValue(t, svc.started)
	if started.request.DisplayID != 2 || p.listener != nil || p.socket != nil {
		t.Fatal("wrong display or unexpected viewer")
	}
	enc := &vtEncoder{}
	defer enc.close()
	const width, height = 320, 180
	dest := &net.UDPAddr{IP: transport.LocalIP(), Port: started.request.ReceiverPort}
	for seq, luma := range []byte{0, 255} {
		since := time.Now()
		rgba := bytes.Repeat([]byte{luma, luma, luma, 255}, width*height)
		pic, err := enc.encode(decodedPicture{rgba: rgba, width: width, height: height}, width, height, 30, uint64(seq)*33333, true)
		if err != nil {
			t.Fatal(err)
		}
		packet := aggregation([]byte{0x78}, annexNALs(pic.annexB)...)
		if _, err := sender.WriteTo(testRTP(uint16(seq), uint32(seq)*3000, 42, 123, true, packet), dest); err != nil {
			t.Fatal(err)
		}
		frame, ok := p.WaitFrame(ctx, since, time.Second)
		if !ok || frame.DisplayID != 2 || frame.Rotation != 90 || frame.Width != width || frame.Height != height ||
			len(frame.RGBA) != len(rgba) || (frame.RGBA[0] > 127) != (luma > 127) {
			t.Fatalf("missing, stale or incorrect decoded picture %d", seq)
		}
	}
	if err := p.Stop(ctx); err != nil {
		t.Fatal(err)
	}
	stopped := receiveTestValue(t, svc.stopped)
	if len(stopped) != 1 || stopped[0] != started.id || !svc.closed.Load() {
		t.Fatal("snapshot did not release its own stream")
	}
}
