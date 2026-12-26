package phone

import (
	"context"
	"log/slog"
	"time"

	"github.com/steerlabs/opensteer/iphone-bridge/internal/wire"
)

const (
	frameMaxAge    = 250 * time.Millisecond
	frameWait      = 5 * time.Second
	captureTimeout = 8 * time.Second
)

// An agent owns its copied pixels. A viewer leaving cannot revoke them, but
// a privacy transition (even one that was later lifted) or a different
// display session must invalidate the read. Caller holds displayMu.
func (s *screenSession) validViewLocked(d *displaySession, visibleAfter time.Time) bool {
	return (s.display == d || s.display == nil) && !d.ending && d.hidden == "" && d.visibleAfter == visibleAfter
}

type capturedScreen struct {
	frame        *MediaFrame
	view         *displaySession
	visibleAfter time.Time
	jpeg         []byte
	geometry     Geometry
}

// Neither viewer nor agent input may be verified with pre-input pixels.
func (s *screenSession) markInputComplete() {
	s.displayMu.Lock()
	s.lastInput = time.Now()
	s.displayMu.Unlock()
}

// capture runs in the existing phone lane. A viewer may stop while we wait,
// but no other observation or viewer can start a competing producer. A frame is
// encoded only for a caller that wants the screenshot; OCR reads its pixels.
func (s *screenSession) capture(ctx context.Context, epoch uint64, state DeviceState, screenshot bool, guard func() error) (result capturedScreen, err error) {
	start := time.Now()
	source := "viewer"
	defer func() {
		reason := ""
		if err != nil {
			reason = string(Classify(err, wire.NativeServiceFailed).Code)
		}
		slog.Debug("bridge.capture", "source", source, "reason", reason, "durationMs", time.Since(start).Milliseconds())
	}()
	ctx, cancel := context.WithTimeout(ctx, captureTimeout)
	defer cancel()
	s.displayMu.Lock()
	d, since := s.display, s.lastInput
	if d != nil {
		result.view, result.visibleAfter = d, d.visibleAfter
		if d.ref.NativeEpoch != epoch || d.displayID != state.DisplayID || state.Rotation == nil ||
			d.rotation != *state.Rotation || !s.validViewLocked(d, result.visibleAfter) {
			s.displayMu.Unlock()
			return result, wire.Fail(wire.StaleObservation)
		}
		if d.visibleAfter.After(since) {
			since = d.visibleAfter
		}
	}
	s.displayMu.Unlock()
	if d != nil {
		if err := guard(); err != nil {
			return result, err
		}
		result.frame, err = readFrame(ctx, d.pipeline, state, since)
		if err != nil {
			s.displayMu.Lock()
			detached := s.display == nil && s.validViewLocked(d, result.visibleAfter)
			s.displayMu.Unlock()
			if !detached || ctx.Err() != nil {
				return result, err
			}
			// Stop won the race before we had any pixels. Finish that stop,
			// then take a new sample without bringing the viewer back.
			result = capturedScreen{}
		}
	}
	if result.frame == nil {
		if err := s.waitDisplayClose(ctx); err != nil {
			return result, err
		}
		if err := guard(); err != nil {
			return result, err
		}
		if s.native == nil || !s.native.useDisplayCapture() {
			source = "png"
			png, err := s.backend.Capture(ctx, state.uniqueID)
			if err != nil {
				return result, err
			}
			// This path has no frame, so OCR reads the JPEG whether or not it is delivered.
			result.jpeg, result.geometry, err = encodeScreenshot(png)
			return result, err
		}
		source = "display"
		result.frame, err = s.native.snapshot(ctx, state)
		if err != nil {
			return result, err
		}
	}
	if screenshot {
		result.jpeg, result.geometry, err = encodeMediaScreenshot(result.frame)
	} else if _, err = frameImage(result.frame); err == nil {
		result.geometry = deliveredGeometry(result.frame.Width, result.frame.Height)
	}
	if err != nil {
		clear(result.frame.RGBA)
	}
	return result, err
}

func (s *Session) useDisplayCapture() bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.captureServiceLocked() == DisplayService
}

// A one-shot producer has no viewer socket, encoder output, or idle timer.
// It owns its transport until the scoped stop completes, even on cancellation.
func (s *Session) snapshot(ctx context.Context, state DeviceState) (*MediaFrame, error) {
	if !servicePresent(s, DisplayService) {
		return nil, wire.Fail(wire.ServiceMissing)
	}
	if state.Rotation == nil || state.DisplayID == 0 {
		return nil, wire.Fail(wire.GeometryUnavailable)
	}
	life, cancel := context.WithCancel(context.WithoutCancel(ctx))
	defer cancel()
	pipeline, err := s.mediaFactory(life, s, MediaPipelineConfig{
		SnapshotOnly: true, DisplayID: state.DisplayID, Rotation: *state.Rotation,
	})
	if err != nil || pipeline == nil {
		return nil, wire.Fail(wire.NativeServiceFailed)
	}
	defer func() {
		stopCtx, stop := context.WithTimeout(life, 4*time.Second)
		defer stop()
		if err := pipeline.Stop(stopCtx); err != nil {
			slog.Debug("bridge.capture", "source", "display-stop", "reason", string(Classify(err, wire.NativeServiceFailed).Code))
		}
	}()
	since := time.Now()
	if _, err := pipeline.Start(ctx); err != nil {
		return nil, Classify(err, wire.NativeServiceFailed)
	}
	return readFrame(ctx, pipeline, state, since)
}

func readFrame(ctx context.Context, pipeline MediaPipeline, state DeviceState, since time.Time) (*MediaFrame, error) {
	if state.Rotation == nil {
		return nil, wire.Fail(wire.GeometryUnavailable)
	}
	wait, cancel := context.WithTimeout(ctx, frameWait)
	defer cancel()
	frame, ok := pipeline.WaitFrame(wait, since, frameMaxAge)
	if wait.Err() != nil {
		if frame != nil {
			clear(frame.RGBA)
		}
		return nil, Classify(wait.Err(), wire.DeadlineExceeded)
	}
	if !ok || frame == nil {
		return nil, wire.Fail(wire.NativeServiceFailed)
	}
	age := time.Since(frame.CapturedAt)
	if frame.DisplayID != state.DisplayID || frame.Rotation != *state.Rotation ||
		frame.CapturedAt.Before(since) || age < 0 || age > frameMaxAge ||
		frame.Width < 2 || frame.Height < 2 || frame.Width > 4096 || frame.Height > 4096 {
		clear(frame.RGBA)
		return nil, wire.Fail(wire.StaleObservation)
	}
	return frame, nil
}
