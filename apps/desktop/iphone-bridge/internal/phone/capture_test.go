package phone

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"math"
	"math/rand/v2"
	"reflect"
	"testing"
	"testing/synctest"
	"time"

	"github.com/danielpaulus/go-ios/ios"
	"github.com/steerlabs/opensteer/iphone-bridge/internal/wire"
)

type observationPipeline struct {
	fixtureMedia
	startErr      error
	wait          func(context.Context, time.Time) (*MediaFrame, bool)
	onStop        func()
	starts, stops int
}

func (p *observationPipeline) Start(context.Context) (string, error) {
	p.starts++
	return "", p.startErr
}
func (p *observationPipeline) Stop(ctx context.Context) error {
	if ctx.Err() != nil {
		return ctx.Err()
	}
	p.stops++
	if p.onStop != nil {
		p.onStop()
	}
	return nil
}
func (p *observationPipeline) WaitFrame(ctx context.Context, since time.Time, age time.Duration) (*MediaFrame, bool) {
	if p.wait != nil {
		return p.wait(ctx, since)
	}
	return captureFixtureFrame(), true
}
func captureFixtureFrame() *MediaFrame {
	return &MediaFrame{DisplayID: 2, Width: 100, Height: 200, CapturedAt: time.Now(), RGBA: make([]byte, 100*200*4)}
}

type observingScreen struct {
	*fixtureScreen
	duringAX func()
}

func (s *observingScreen) AX(ctx context.Context) (AXSnapshot, error) {
	if s.duringAX != nil {
		s.duringAX()
	}
	return s.fixtureScreen.AX(ctx)
}

func captureFixture(t *testing.T) (*screenSession, *observingScreen, *wire.PerformParams, *observationPipeline) {
	t.Helper()
	s, b, p := screenFixture(t)
	b.state.DisplayID = 2
	s.observation.Geometry.DisplayID = 2
	s.observation.State = b.state
	backend := &observingScreen{fixtureScreen: b}
	s.backend = backend
	media := &observationPipeline{}
	session := &Session{screen: s, announced: true, services: ios.RsdHandshakeResponse{Services: map[string]ios.RsdServiceEntry{
		DisplayService: {Port: 1234}, screenshotService: {Port: 1235}, deviceInfoService: {Port: 1236}, hidService: {Port: 1237},
	}}}
	session.mediaFactory = func(_ context.Context, native *Session, cfg MediaPipelineConfig) (MediaPipeline, error) {
		if native != session || !cfg.SnapshotOnly || cfg.StreamID != "" || cfg.SocketPath != "" || cfg.OnState != nil ||
			cfg.DisplayID != b.state.DisplayID || cfg.Rotation != *b.state.Rotation {
			t.Fatal("invalid private snapshot configuration")
		}
		return media, nil
	}
	s.native = session
	t.Cleanup(s.close)
	return s, backend, p, media
}

func attachCaptureViewer(s *screenSession, params *wire.PerformParams) *observationPipeline {
	pipeline := &observationPipeline{}
	_, cancel := context.WithCancel(context.Background())
	s.display = &displaySession{
		ref:      wire.DisplayRef{NativeEpoch: params.NativeEpoch, BindingToken: params.BindingToken, StreamID: "viewer"},
		pipeline: pipeline, displayID: 2, visibleAfter: time.Now(), cancel: cancel,
	}
	return pipeline
}

func TestObservationSurvivesViewerDeparture(t *testing.T) {
	s, b, p, cold := captureFixture(t)
	owned := attachCaptureViewer(s, p)
	m := NewManager(t.Context(), nil, nil)
	m.phones["phone"] = &localPhone{
		id: "phone", binding: p.BindingToken, sessionID: p.SessionID, epoch: p.NativeEpoch,
		access: "control", session: s.native, entry: ios.DeviceEntry{DeviceID: 1},
		lane: make(chan struct{}, 1), routeCtx: t.Context(),
	}
	t.Cleanup(func() { _ = m.Close() })
	ref := s.display.ref
	include := true
	observe := func() *Observation {
		t.Helper()
		got, err := m.screenOperation(t.Context(), &wire.ObserveParams{ScreenRef: p.ScreenRef, IncludeScreenshot: &include})
		if err != nil {
			t.Fatal(err)
		}
		o := got.(*Observation)
		if s.observation == nil || s.observation.Screenshot != nil {
			t.Fatal("action reference retained the screenshot")
		}
		if (o.Screenshot != nil) != include || o.Geometry.DisplayID != 2 || o.Geometry.Width != 100 || o.Geometry.Height != 200 || b.captures != 0 {
			t.Fatal("missing observation or accidental PNG request")
		}
		return o
	}
	before := observe()
	beforeTime := time.Now()
	p.ObservationToken, p.GeometryRevision = before.ObservationToken, before.GeometryRevision
	paused := false
	if _, err := m.displayOperation(t.Context(), "display.demand", &wire.DisplayDemandParams{DisplayRef: ref, Active: &paused}); err != nil {
		t.Fatal(err)
	}
	if _, err := m.screenOperation(t.Context(), p); err != nil {
		t.Fatal(err)
	}
	owned.wait = func(ctx context.Context, since time.Time) (*MediaFrame, bool) {
		if since.IsZero() || !since.After(beforeTime) {
			t.Fatal("post-action observation could reuse a pre-tap frame")
		}
		return captureFixtureFrame(), true
	}
	// The input has completed, but the post-action read is still in AX.
	b.duringAX = func() {
		if _, err := m.displayOperation(t.Context(), "display.stop", &ref); err != nil {
			t.Fatal(err)
		}
	}
	after := observe()
	if owned.stops != 1 || cold.starts != 0 || after.ObservationToken == before.ObservationToken {
		t.Fatal("viewer stop lost or repeated the agent read")
	}
	b.duringAX = nil
	include = false
	observe()
	include = true
	observe()
	if cold.starts != 2 || cold.stops != 2 || s.display != nil || len(b.channel.sent) != 2 {
		t.Fatal("unexpected stream lifetime or replayed tap")
	}
}

func TestObservationViewerStopsBeforeFirstFrame(t *testing.T) {
	s, b, p, cold := captureFixture(t)
	view := attachCaptureViewer(s, p)
	view.wait = func(ctx context.Context, since time.Time) (*MediaFrame, bool) {
		if err := s.stopDisplay(ctx, nil); err != nil {
			t.Fatal(err)
		}
		return nil, false
	}
	include := true
	v, err := s.observe(t.Context(), &wire.ObserveParams{ScreenRef: p.ScreenRef, IncludeScreenshot: &include}, okay)
	if err != nil || v.(*Observation).Screenshot == nil || view.stops != 1 || cold.starts != 1 || cold.stops != 1 || b.captures != 0 {
		t.Fatalf("viewer handoff failed: %v", err)
	}
}

func TestObservationWaitsForViewerCleanup(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		s, b, p, cold := captureFixture(t)
		view := attachCaptureViewer(s, p)
		stopping, release := make(chan struct{}), make(chan struct{})
		view.onStop = func() {
			close(stopping)
			<-release
		}
		view.wait = func(context.Context, time.Time) (*MediaFrame, bool) {
			<-stopping
			return nil, false
		}
		include := true
		read, stopped := make(chan error, 1), make(chan error, 1)
		go func() {
			_, err := s.observe(t.Context(), &wire.ObserveParams{ScreenRef: p.ScreenRef, IncludeScreenshot: &include}, okay)
			read <- err
		}()
		synctest.Wait()
		go func() { stopped <- s.stopDisplay(t.Context(), nil) }()
		synctest.Wait()
		if cold.starts != 0 || len(read) != 0 || view.stops != 1 {
			t.Error("observation overlapped an unfinished viewer stop")
		}
		close(release)
		if err := <-stopped; err != nil {
			t.Fatal(err)
		}
		if err := <-read; err != nil || cold.starts != 1 || cold.stops != 1 || b.captures != 0 {
			t.Fatalf("incorrect handoff: %v", err)
		}
	})
}

func TestViewerStopDuringAgentSwipe(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		s, b, p, cold := captureFixture(t)
		view := attachCaptureViewer(s, p)
		detached := make(chan struct{})
		s.display.monitorDone = detached
		s.display.cancelMonitor = func() { close(detached) }
		p.Actions[0].Kind = "swipe"
		p.Actions[0].To = &wire.Point{X: 50, Y: 160}
		p.Actions[0].DurationMs = 64
		stopped := make(chan error, 1)
		started := false
		result, err := s.perform(t.Context(), p, okay, func(ctx context.Context, _ time.Duration) error {
			if !started {
				started = true
				go func() { stopped <- s.stopDisplay(t.Context(), nil) }()
				<-detached // Stop has detached the viewer before acquiring the input lock.
			}
			return ctx.Err()
		})
		if err != nil || !started || result.(PerformResult).CompletedSteps != 1 {
			t.Fatalf("viewer interrupted the gesture: %v", err)
		}
		if err := <-stopped; err != nil || view.stops != 1 || len(b.channel.sent) != 6 || cold.starts != 0 {
			t.Fatalf("gesture was repeated or did not release: %v", err)
		}
	})
}

func TestObservationDoesNotDowngradeOrRetainPixels(t *testing.T) {
	for _, tc := range []string{"start-failed", "cancelled", "stale", "wrong-display", "rotated", "no-frame", "locked", "private", "app-changed", "revoked", "privacy-cycle", "before-action"} {
		t.Run(tc, func(t *testing.T) {
			s, b, p, cold := captureFixture(t)
			ctx, cancel := context.WithCancel(t.Context())
			defer cancel()
			want := wire.StaleObservation
			guard := okay
			guardRevoked := false
			if tc == "start-failed" {
				cold.startErr = errors.New("negotiation failed")
				want = wire.NativeServiceFailed
			}
			if tc == "cancelled" {
				want = wire.Cancelled
			}
			if tc == "no-frame" {
				want = wire.NativeServiceFailed
			}
			if tc == "app-changed" {
				b.foreground = &Foreground{AppID: "first"}
			}
			if tc == "privacy-cycle" {
				attachCaptureViewer(s, p)
				b.duringAX = func() {
					s.hideDisplay("protected", "locked-screen")
					s.applyPrivacy(b.state, nil, true)
					_ = s.stopDisplay(ctx, nil)
				}
			}
			if tc == "before-action" {
				old := captureFixtureFrame()
				if _, err := s.perform(ctx, p, okay, noWait); err != nil {
					t.Fatal(err)
				}
				view := attachCaptureViewer(s, p)
				s.display.visibleAfter = time.Time{}
				view.wait = func(context.Context, time.Time) (*MediaFrame, bool) { return old, true }
			}
			cold.wait = func(_ context.Context, _ time.Time) (*MediaFrame, bool) {
				frame := captureFixtureFrame()
				switch tc {
				case "cancelled":
					cancel()
				case "stale":
					frame.CapturedAt = time.Now().Add(-time.Second)
				case "wrong-display":
					frame.DisplayID++
				case "rotated":
					frame.Rotation = 90
				case "no-frame":
					return nil, false
				case "locked":
					b.state.Lock = "locked"
				case "private":
					b.foreground = &Foreground{AppID: opensteerAppID}
				case "app-changed":
					b.foreground = &Foreground{AppID: "second"}
				case "revoked":
					guardRevoked = true
				}
				return frame, true
			}
			if tc == "revoked" {
				want = wire.StaleEpoch
				guard = func() error {
					if guardRevoked {
						return wire.Fail(wire.StaleEpoch)
					}
					return nil
				}
			}
			include := true
			got, err := s.observe(ctx, &wire.ObserveParams{ScreenRef: p.ScreenRef, IncludeScreenshot: &include}, guard)
			switch tc {
			case "locked":
				if err != nil || got.(*ScreenStatus).Reason != wire.PhoneLocked {
					t.Fatal("lock did not redact the frame")
				}
			case "private":
				if err != nil || got.(*Observation).Screenshot != nil || len(got.(*Observation).Nodes) != 0 {
					t.Fatal("private app content escaped")
				}
			default:
				failure(t, err, want, "not-started")
			}
			if b.captures != 0 || cold.starts != cold.stops || s.observation != nil {
				t.Fatal("unexpected PNG, retained stream or observation")
			}
		})
	}
}

func TestObservationSelectsSourceByCapability(t *testing.T) {
	for _, service := range []string{DisplayService, screenshotService} {
		t.Run(service, func(t *testing.T) {
			s, b, p, media := captureFixture(t)
			if service == DisplayService {
				delete(s.native.services.Services, screenshotService)
			} else {
				delete(s.native.services.Services, DisplayService)
			}
			if s.native.capabilities().Observe != nil || !developerServicesPresent(s.native) {
				t.Fatal("usable capture service did not pass readiness")
			}
			include := true
			got, err := s.observe(t.Context(), &wire.ObserveParams{ScreenRef: p.ScreenRef, IncludeScreenshot: &include}, okay)
			if err != nil || got.(*Observation).Screenshot == nil || b.captures+media.starts != 1 ||
				(media.starts == 1) != (service == DisplayService) || media.stops != media.starts {
				t.Fatalf("capture and readiness disagree: %v", err)
			}
		})
	}
}

func TestObservationPartialServiceRefresh(t *testing.T) {
	s, b, p, video := captureFixture(t)
	native := s.native
	available := true
	native.newRSD = func(context.Context) (RSD, error) {
		services := map[string]ios.RsdServiceEntry{
			deviceInfoService: {Port: 101}, screenshotService: {Port: 102}, hidService: {Port: 103},
		}
		if available {
			services[DisplayService] = ios.RsdServiceEntry{Port: 104}
		}
		return selectedRSD{ios.RsdHandshakeResponse{Udid: native.identity, Services: services}}, nil
	}
	include := true
	for _, present := range []bool{true, false, true} {
		available = present
		if err := native.Refresh(t.Context()); err != nil {
			t.Fatal(err)
		}
		blocker := native.capabilities().Observe
		got, err := s.observe(t.Context(), &wire.ObserveParams{ScreenRef: p.ScreenRef, IncludeScreenshot: &include}, okay)
		if present {
			if err != nil || blocker != nil || got.(*Observation).Screenshot == nil {
				t.Fatalf("display failed to recover: %v", err)
			}
		} else {
			failure(t, err, wire.ServiceMissing, "not-started")
			if blocker == nil || *blocker != wire.ServiceMissing {
				t.Fatal("advertised a missing service as ready")
			}
		}
	}
	if b.captures != 0 || video.starts != 2 || video.stops != 2 {
		t.Fatal("partial discovery triggered PNG or leaked a stream")
	}
}

func TestObservationAfterViewerInput(t *testing.T) {
	s, b, p, cold := captureFixture(t)
	view := attachCaptureViewer(s, p)
	old := captureFixtureFrame()
	x, y := 0.2, 0.4
	events := []wire.DisplayInputEvent{
		{Kind: "pointer", Phase: "down", X: &x, Y: &y},
		{Kind: "pointer", Phase: "up", X: &x, Y: &y},
	}
	if err := s.displayInput(t.Context(), s.display, nil, events, okay, noWait); err != nil {
		t.Fatal(err)
	}
	view.wait = func(_ context.Context, since time.Time) (*MediaFrame, bool) {
		if !since.After(old.CapturedAt) {
			t.Fatal("viewer tap did not invalidate the old picture")
		}
		return captureFixtureFrame(), true
	}
	include := true
	got, err := s.observe(t.Context(), &wire.ObserveParams{ScreenRef: p.ScreenRef, IncludeScreenshot: &include}, okay)
	if err != nil || got.(*Observation).Screenshot == nil || b.captures != 0 || cold.starts != 0 || len(b.channel.sent) != 2 {
		t.Fatalf("unexpected post-input capture: %v", err)
	}
}

// An agent may read a screen without its picture and act on it, so a point means the same place
// either way, at every size a phone draws and whichever way it is held.
func TestObservationGeometryIsTheSameWithoutItsScreenshot(t *testing.T) {
	for _, size := range []struct{ width, height int }{{1178, 2556}, {2556, 1178}, {750, 1334}, {333, 719}, {100, 200}} {
		t.Run(fmt.Sprintf("%dx%d", size.width, size.height), func(t *testing.T) {
			s, _, p, media := captureFixture(t)
			media.wait = func(context.Context, time.Time) (*MediaFrame, bool) {
				frame := captureFixtureFrame()
				frame.Width, frame.Height = size.width, size.height
				frame.RGBA = make([]byte, size.width*size.height*4)
				return frame, true
			}
			observe := func(include bool) *Observation {
				t.Helper()
				got, err := s.observe(t.Context(), &wire.ObserveParams{ScreenRef: p.ScreenRef, IncludeScreenshot: &include}, okay)
				if err != nil {
					t.Fatal(err)
				}
				o := got.(*Observation)
				if (o.Screenshot != nil) != include {
					t.Fatalf("screenshot present = %v, want %v", o.Screenshot != nil, include)
				}
				return o
			}
			with, without := observe(true), observe(false)
			if !reflect.DeepEqual(with.Geometry, without.Geometry) {
				t.Fatalf("geometry differs: %+v with a screenshot, %+v without", with.Geometry, without.Geometry)
			}
			if with.Geometry.CaptureWidth == 0 || with.Geometry.Width == 0 {
				t.Fatalf("empty geometry: %+v", with.Geometry)
			}
			if !reflect.DeepEqual(with.Foreground, without.Foreground) || !reflect.DeepEqual(with.State, without.State) {
				t.Fatal("the screen's state depends on whether its picture was asked for")
			}
		})
	}
}

// The picture is encoded only when it is delivered. Targets, geometry and what OCR reads stay the same.
func TestObservationWithoutScreenshotEncodesNothing(t *testing.T) {
	const width, height = 886, 1920
	pixels := make([]byte, width*height*4)
	for i := range pixels {
		pixels[i] = byte(i * 7)
		if i%4 == 3 {
			pixels[i] = 255
		}
	}
	observed := map[bool]*Observation{}
	for _, include := range []bool{true, false} {
		s, b, p, media := captureFixture(t)
		b.state.viewport = AXFrame{Width: 393, Height: 852}
		b.ax = AXSnapshot{viewportFrames: true, Nodes: []AXNode{{NodeID: "n1", Label: "fixture", Source: "ax", nativeFrame: &AXFrame{X: 10, Y: 20, Width: 30, Height: 15}}}}
		media.wait = func(context.Context, time.Time) (*MediaFrame, bool) {
			return &MediaFrame{DisplayID: 2, Width: width, Height: height, CapturedAt: time.Now(), RGBA: bytes.Clone(pixels)}, true
		}
		s.visionOCR = func(_ context.Context, frame MediaFrame) ([]OCRBox, error) {
			if !bytes.Equal(frame.RGBA, pixels) || frame.Width != width || frame.Height != height {
				t.Fatal("OCR did not read the captured pixels")
			}
			return []OCRBox{{Text: "visible", X: 500, Y: 900, Width: 200, Height: 60, Confidence: 1}}, nil
		}
		capture, err := s.capture(t.Context(), p.NativeEpoch, b.state, include, okay)
		if err != nil || (capture.jpeg != nil) != include {
			t.Fatalf("screenshot %t: encoded %d bytes, %v", include, len(capture.jpeg), err)
		}
		got, err := s.observe(t.Context(), &wire.ObserveParams{ScreenRef: p.ScreenRef, IncludeScreenshot: &include}, okay)
		if err != nil {
			t.Fatal(err)
		}
		observed[include] = got.(*Observation)
		for i := range observed[include].Nodes {
			if observed[include].Nodes[i].Source == "ocr" {
				observed[include].Nodes[i].NodeID = "ocr" // minted at random
			}
		}
	}
	with, without := observed[true], observed[false]
	if with.Screenshot == nil || without.Screenshot != nil {
		t.Fatal("the screenshot did not follow the request")
	}
	if with.Screenshot.Width != with.Geometry.Width || with.Screenshot.Height != with.Geometry.Height {
		t.Fatal("geometry disagrees with the picture")
	}
	if !reflect.DeepEqual(with.Geometry, without.Geometry) || !reflect.DeepEqual(with.Coverage, without.Coverage) {
		t.Fatalf("geometry differs: %+v %+v", with.Geometry, without.Geometry)
	}
	if len(with.Nodes) != 2 || !reflect.DeepEqual(with.Nodes, without.Nodes) {
		t.Fatalf("targets differ: %+v %+v", with.Nodes, without.Nodes)
	}
}

func TestObservationWithoutScreenshotRefusesABrokenFrame(t *testing.T) {
	s, _, p, media := captureFixture(t)
	media.wait = func(context.Context, time.Time) (*MediaFrame, bool) {
		frame := captureFixtureFrame()
		frame.RGBA = frame.RGBA[:4]
		return frame, true
	}
	include := false
	_, err := s.observe(t.Context(), &wire.ObserveParams{ScreenRef: p.ScreenRef, IncludeScreenshot: &include}, okay)
	failure(t, err, wire.NativeServiceFailed, "not-started")
}

// A screen of per-pixel noise does not fit at the first size, so its picture is delivered smaller.
// An observation without the picture keeps the first size; the same target is still the same place.
func TestTargetsLandOnTheSamePointWhenThePictureShrinks(t *testing.T) {
	const side = 1072
	noise := rand.New(rand.NewPCG(1, 2))
	pixels := bytes.Repeat([]byte{255}, side*side*4)
	for i := 0; i < len(pixels); i += 4 {
		v := byte(255 * noise.IntN(2))
		pixels[i], pixels[i+1], pixels[i+2] = v, v, v
	}
	for _, rotation := range []int{0, 270} {
		points := map[bool][]wire.Point{}
		sizes := map[bool]Geometry{}
		for _, include := range []bool{true, false} {
			s, b, p, media := captureFixture(t)
			b.state.Rotation = &rotation
			b.state.viewport = AXFrame{Width: 400, Height: 400}
			b.ax = AXSnapshot{viewportFrames: true, Nodes: []AXNode{
				{NodeID: "n1", Label: "corner", Source: "ax", nativeFrame: &AXFrame{X: 0, Y: 0, Width: 8, Height: 6}},
				{NodeID: "n2", Label: "far corner", Source: "ax", nativeFrame: &AXFrame{X: 391, Y: 393, Width: 9, Height: 7}},
			}}
			media.wait = func(context.Context, time.Time) (*MediaFrame, bool) {
				return &MediaFrame{DisplayID: 2, Rotation: rotation, Width: side, Height: side, CapturedAt: time.Now(), RGBA: bytes.Clone(pixels)}, true
			}
			s.visionOCR = func(context.Context, MediaFrame) ([]OCRBox, error) {
				return []OCRBox{{Text: "read", X: 501, Y: 703, Width: 97, Height: 31, Confidence: 1}}, nil
			}
			got, err := s.observe(t.Context(), &wire.ObserveParams{ScreenRef: p.ScreenRef, IncludeScreenshot: &include}, okay)
			if err != nil {
				t.Fatal(err)
			}
			o := got.(*Observation)
			sizes[include] = o.Geometry
			if len(o.Nodes) != 3 {
				t.Fatalf("rotation %d: %d targets", rotation, len(o.Nodes))
			}
			for _, node := range o.Nodes {
				point, err := targetPoint(o, &wire.Target{NodeID: node.NodeID})
				if err != nil {
					t.Fatal(err)
				}
				points[include] = append(points[include], point)
			}
		}
		if sizes[true].Width != side*3/4 || sizes[false].Width != side {
			t.Fatalf("the picture did not shrink: %+v %+v", sizes[true], sizes[false])
		}
		for i, with := range points[true] {
			without, same := points[false][i], 1e-9
			if i == 2 {
				// OCR boxes are scaled by width and points by width-1, so sizes differ within half a pixel.
				same = 0.5 / (side - 1)
			}
			if math.Abs(with.X-without.X) > same || math.Abs(with.Y-without.Y) > same {
				t.Errorf("rotation %d target %d: %+v with the picture, %+v without", rotation, i, with, without)
			}
		}
	}
}
