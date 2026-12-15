package phone

import (
	"context"
	"time"

	"github.com/steerlabs/opensteer/iphone-bridge/internal/wire"
)

const screenshotService = "com.apple.coredevice.screencaptureservice"
const hidService = "com.apple.coredevice.hid.indigo"
const appService = "com.apple.coredevice.appservice"
const inventoryService = "com.apple.mobile.installation_proxy.shim.remote"
const linkReadyTimeout = 120 * time.Second

func reasonPointer(reason wire.Reason) *wire.Reason {
	if reason == "" {
		return nil
	}
	return &reason
}
func unavailableCapabilities(reason wire.Reason, mediaAvailable bool) wire.Capabilities {
	liveVideo := reasonPointer(wire.Unsupported)
	if mediaAvailable {
		liveVideo = reasonPointer(reason)
	}
	return wire.Capabilities{
		Observe:        reasonPointer(reason),
		Act:            reasonPointer(reason),
		Launch:         reasonPointer(reason),
		InstalledApps:  reasonPointer(reason),
		Text:           reasonPointer(reason),
		Clear:          reasonPointer(reason),
		IndexedTargets: reasonPointer(reason),
		LiveVideo:      liveVideo,
		Wake:           reasonPointer(reason),
		Unlock:         reasonPointer(reason),
	}
}
func (s *Session) setDDIReason(reason wire.Reason) {
	s.mu.Lock()
	s.ddiReason = reason
	s.mu.Unlock()
}
func (s *Session) hasDDIReason() bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.ddiReason != ""
}

// Prefer the display decoder whenever available. PNG is a compatibility
// path for phones without display service. Once a verified tunnel offers
// display, a partial service refresh must never silently switch it to PNG.
// Caller holds s.mu.
func (s *Session) captureServiceLocked() string {
	if s.mediaFactory != nil && (s.displaySeen || s.services.GetPort(DisplayService) > 0) {
		return DisplayService
	}
	return screenshotService
}

// capabilities reports structural Apple service readiness only.
// Momentary screen state (lock, sleep, rotation, foreground app) is never mixed into
// capabilities; every observe, perform, and display operation enforces it live and fails closed.
func (s *Session) capabilities() wire.Capabilities {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return unavailableCapabilities(wire.PhoneDisconnected, s.mediaFactory != nil)
	}
	if !s.announced {
		return unavailableCapabilities(wire.NotInitialized, s.mediaFactory != nil)
	}
	if s.services.Udid != s.identity {
		return unavailableCapabilities(wire.IdentityMismatch, s.mediaFactory != nil)
	}
	missingReason := wire.ServiceMissing
	if s.ddiReason != "" {
		missingReason = s.ddiReason
	}
	available := func(names ...string) *wire.Reason {
		for _, name := range names {
			if s.services.GetPort(name) < 1 {
				return reasonPointer(missingReason)
			}
		}
		return nil
	}
	result := wire.Capabilities{
		Observe:       available(deviceInfoService, s.captureServiceLocked()),
		Act:           available(deviceInfoService, hidService),
		Launch:        available(deviceInfoService, appService, inventoryService),
		InstalledApps: available(inventoryService),
		Text:          available(deviceInfoService, hidService, pasteboardService, deviceHubAXService),
		Clear:         available(deviceInfoService, hidService, deviceHubAXService),
		LiveVideo:     reasonPointer(wire.Unsupported),
		Wake:          available(deviceInfoService, hidService),
		Unlock:        available(deviceInfoService, hidService),
	}
	result.IndexedTargets = result.Act
	if result.IndexedTargets == nil && s.services.GetPort(deviceHubAXService) < 1 && s.visionOCR == nil {
		result.IndexedTargets = reasonPointer(wire.GeometryUnavailable)
	}
	if s.mediaFactory != nil {
		result.LiveVideo = available(deviceInfoService, DisplayService)
	}
	return result
}

func (s *Session) stopControl() error {
	s.mu.Lock()
	screen := s.screen
	s.mu.Unlock()
	if screen != nil {
		screen.closeAgent()
	}
	return nil
}

type transportAttempt struct {
	epoch   uint64
	done    chan struct{}
	session *Session
	err     error
}

type linkAttempt struct {
	epoch   uint64
	token   string
	done    chan struct{}
	session *Session
	err     error
}

func (m *Manager) bumpEpochLocked(p *localPhone) {
	p.epoch++
	p.readinessReason = ""
	p.ready = nil
	p.transport = nil
	if p.routeCancel != nil {
		p.routeCancel()
	}
	p.routeCtx, p.routeCancel = context.WithCancel(m.ctx)
}

func (s *Session) isAnnounced() bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.announced
}

// ensureReady is the single-flight link state machine shared by binding.probe,
// session.open, phone.installedApps, and display.start. The attempt runs under
// the phone's route lifetime rather than any caller's context so a caller timeout
// or cancellation never aborts an in-flight tunnel/DDI mount or poisons readiness.
// When requiredService is non-empty and the live session already satisfies it
// without a DDI error, ensureReady returns immediately without re-handshaking.
func (m *Manager) ensureReady(ctx context.Context, p *localPhone, ref wire.PhoneRef, token string, requiredService string) (*Session, error) {
	if err := ctx.Err(); err != nil {
		return nil, Classify(err, wire.Cancelled)
	}
	m.mu.Lock()
	if m.closed || p.entry.DeviceID == 0 || p.epoch != ref.NativeEpoch || p.binding != token {
		m.mu.Unlock()
		return nil, wire.Fail(wire.StaleEpoch)
	}
	if requiredService != "" && p.session != nil && p.readinessReason == "" && !p.session.hasDDIReason() {
		s := p.session
		if servicePresent(s, requiredService) || (requiredService == DisplayService && !s.isAnnounced()) {
			m.mu.Unlock()
			return s, nil
		}
	}
	attempt := p.ready
	if attempt == nil || attempt.epoch != ref.NativeEpoch || attempt.token != token {
		route := p.routeCtx
		if route == nil {
			route = m.workCtx
		}
		attempt = &linkAttempt{
			epoch: ref.NativeEpoch,
			token: token,
			done:  make(chan struct{}),
		}
		p.ready = attempt
		p.operations++
		m.wg.Add(1)
		go func(a *linkAttempt, routeCtx context.Context) {
			defer m.wg.Done()
			defer m.finishPhoneOperation(p)
			defer close(a.done)
			attemptCtx, cancel := context.WithTimeout(routeCtx, linkReadyTimeout)
			defer cancel()
			stopWork := context.AfterFunc(m.workCtx, cancel)
			defer stopWork()

			var readinessReason wire.Reason
			s, err := m.ensureTransport(attemptCtx, p)
			if err != nil {
				readinessReason = Classify(err, wire.NativeServiceFailed).Code
			} else {
				err = m.ensureDeveloperServices(attemptCtx, p, s)
				if err != nil && !s.hasDDIReason() {
					readinessReason = Classify(err, wire.NativeServiceFailed).Code
				}
			}
			a.session, a.err = s, err

			publish := false
			m.mu.Lock()
			if p.ready == a {
				p.ready = nil
			}
			if !m.closed && p.epoch == a.epoch && p.binding == a.token {
				if err == nil {
					p.readinessReason = ""
					m.revision++
					publish = true
				} else if routeCtx.Err() == nil && m.workCtx.Err() == nil && readinessReason != wire.Cancelled {
					p.readinessReason = readinessReason
					m.revision++
					publish = true
				}
			}
			m.mu.Unlock()
			if publish && m.publish != nil {
				m.publish(m.roster())
			}
		}(attempt, route)
	}
	m.mu.Unlock()

	select {
	case <-attempt.done:
		m.mu.Lock()
		stale := m.closed || p.epoch != ref.NativeEpoch || p.binding != token
		m.mu.Unlock()
		if stale {
			return nil, wire.Fail(wire.StaleEpoch)
		}
		return attempt.session, attempt.err
	case <-ctx.Done():
		return nil, Classify(ctx.Err(), wire.Cancelled)
	}
}

func (m *Manager) probe(ctx context.Context, token string) error {
	m.mu.Lock()
	p := m.findBinding(token)
	if p == nil {
		m.mu.Unlock()
		return wire.Fail(wire.NoSession)
	}
	ref := wire.PhoneRef{LocalPhoneID: p.id, NativeEpoch: p.epoch}
	m.mu.Unlock()
	_, err := m.ensureReady(ctx, p, ref, token, "")
	return err
}

func (m *Manager) ensureTransport(ctx context.Context, p *localPhone) (*Session, error) {
	if err := ctx.Err(); err != nil {
		return nil, Classify(err, wire.Cancelled)
	}
	m.mu.Lock()
	if m.closed || p.entry.DeviceID == 0 {
		m.mu.Unlock()
		return nil, wire.Fail(wire.StaleEpoch)
	}
	if p.session != nil {
		s := p.session
		m.mu.Unlock()
		return s, nil
	}
	epoch := p.epoch
	attempt := p.transport
	if attempt == nil || attempt.epoch != epoch {
		route := p.routeCtx
		if route == nil {
			route = m.workCtx
		}
		attempt = &transportAttempt{
			epoch: epoch,
			done:  make(chan struct{}),
		}
		p.transport = attempt
		p.operations++
		m.wg.Add(1)
		go func(a *transportAttempt, routeCtx context.Context) {
			defer m.wg.Done()
			defer m.finishPhoneOperation(p)
			defer close(a.done)
			attemptCtx, cancelAttempt := context.WithTimeout(routeCtx, linkReadyTimeout)
			defer cancelAttempt()
			stopWork := context.AfterFunc(m.workCtx, cancelAttempt)
			defer stopWork()

			lifetime, cancelLifetime := context.WithCancel(m.ctx)
			session, err := m.openTransport(lifetime, attemptCtx, p)
			if err != nil {
				cancelLifetime()
				m.mu.Lock()
				if p.transport == a {
					p.transport = nil
				}
				m.mu.Unlock()
				a.err = err
				return
			}
			m.mu.Lock()
			if p.transport == a {
				p.transport = nil
			}
			if m.closed || p.epoch != a.epoch || lifetime.Err() != nil {
				m.mu.Unlock()
				cancelLifetime()
				_ = session.Close()
				a.err = wire.Fail(wire.StaleEpoch)
				return
			}
			if p.session != nil {
				existing := p.session
				m.mu.Unlock()
				cancelLifetime()
				_ = session.Close()
				a.session = existing
				return
			}
			p.session, p.cancel = session, cancelLifetime
			m.mu.Unlock()
			a.session = session
			if session.Done() != nil {
				go func() {
					<-session.Done()
					m.mu.Lock()
					if p.session == session {
						p.session, p.sessionID = nil, ""
						m.bumpEpochLocked(p)
						m.revision++
					}
					m.mu.Unlock()
					_ = session.Close()
					m.wakeInspections()
					if m.publish != nil {
						m.publish(m.roster())
					}
				}()
			}
		}(attempt, route)
	}
	m.mu.Unlock()

	select {
	case <-attempt.done:
		m.mu.Lock()
		stale := m.closed || p.epoch != epoch
		m.mu.Unlock()
		if stale {
			return nil, wire.Fail(wire.StaleEpoch)
		}
		return attempt.session, attempt.err
	case <-ctx.Done():
		return nil, Classify(ctx.Err(), wire.Cancelled)
	}
}
