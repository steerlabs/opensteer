package phone

import (
	"context"
	"encoding/json"
	"os"
	"testing"
	"time"

	"github.com/danielpaulus/go-ios/ios"
	"github.com/steerlabs/opensteer/iphone-bridge/internal/wire"
)

func TestReadinessSeparatesCandidateEligibilityFromRuntimeCapabilities(t *testing.T) {
	m := newTestManager(t)
	d := ios.DeviceEntry{DeviceID: 1, Properties: ios.DeviceProperties{SerialNumber: "readiness-fixture", ConnectionType: "USB"}}
	m.inventory.Replace([]ios.DeviceEntry{d})
	if err := m.reconcile(); err != nil {
		t.Fatal(err)
	}
	p := m.phones[m.identities["readiness-fixture"]]
	assert := func(want string) map[string]interface{} {
		t.Helper()
		data, _ := json.Marshal(m.roster().Candidates[0])
		var result map[string]interface{}
		if err := json.Unmarshal(data, &result); err != nil {
			t.Fatal(err)
		}
		if result["reason"] != want && !(want == "" && result["reason"] == nil) {
			t.Fatalf("reason = %v, want %q", result["reason"], want)
		}
		return result
	}
	if got := assert("")["capabilities"].(map[string]interface{})["observe"]; got != "not-initialized" {
		t.Fatalf("unopened runtime capability: %v", got)
	}
	screen, _, _ := screenFixture(t)
	s := &Session{identity: p.identity, announced: true, screen: screen, services: ios.RsdHandshakeResponse{Udid: p.identity, Services: map[string]ios.RsdServiceEntry{}}}
	p.session = s
	if got := assert("")["capabilities"].(map[string]interface{})["observe"]; got != "native-service-missing" {
		t.Fatalf("missing runtime service: %v", got)
	}
	for _, service := range []string{deviceInfoService, "com.apple.coredevice.screencaptureservice", "com.apple.coredevice.hid.indigo", "com.apple.coredevice.appservice", "com.apple.mobile.installation_proxy.shim.remote"} {
		s.services.Services[service] = ios.RsdServiceEntry{Port: 1234}
	}
	// Structural capabilities follow announced Apple services immediately without
	// coupling to a cached lock or display probe.
	result := assert("")
	caps := result["capabilities"].(map[string]interface{})
	if caps["observe"] != nil || caps["act"] != nil || caps["installedApps"] != nil || caps["launch"] != nil {
		t.Fatalf("wrong capabilities: %v", caps)
	}
	p.sessionID = "setup"
	p.binding = "binding"
	includeScreenshot := true
	if _, err := m.screenOperation(context.Background(), &wire.ObserveParams{ScreenRef: wire.ScreenRef{BindingToken: "binding", SessionID: "setup", NativeEpoch: p.epoch}, IncludeScreenshot: &includeScreenshot}); err != nil {
		t.Fatal(err)
	}
	result = assert("")
	caps = result["capabilities"].(map[string]interface{})
	if caps["observe"] != nil || caps["act"] != nil || caps["installedApps"] != nil || caps["launch"] != nil {
		t.Fatalf("wrong capabilities after observe: %v", caps)
	}
	for service, operation := range map[string]string{screenshotService: "observe", hidService: "act", appService: "launch", inventoryService: "installedApps"} {
		entry := s.services.Services[service]
		delete(s.services.Services, service)
		data, _ := json.Marshal(s.capabilities())
		var capabilities map[string]interface{}
		_ = json.Unmarshal(data, &capabilities)
		if capabilities[operation] != "native-service-missing" {
			t.Fatalf("missing %s did not disable %s", service, operation)
		}
		if operation != "observe" && capabilities["observe"] != nil {
			t.Fatal("an unrelated service disabled screenshots")
		}
		s.services.Services[service] = entry
	}
	p.sessionID = "setup"
	p.binding = "binding"
	if err := m.closeSession("binding", "setup"); err != nil {
		t.Fatal(err)
	}
	assert("")
	s.services.Udid = "wrong-peer"
	if got := assert("")["capabilities"].(map[string]interface{})["observe"]; got != "identity-mismatch" {
		t.Fatalf("wrong runtime peer: %v", got)
	}
	for _, r := range []wire.Reason{wire.Unsupported, wire.UnsupportedIOS, wire.OwnedElsewhere, wire.USBMuxUnavailable} {
		p.readinessReason = r
		assert(string(r))
	}
	p.readinessReason = wire.TrustRequired
	assert("")
}

type delayedOpenUSB struct {
	fakeUSB
	entered chan struct{}
	resume  chan struct{}
	session *Session
}

func (f *delayedOpenUSB) Open(_ context.Context, request context.Context, _ ios.DeviceEntry) (*Session, error) {
	close(f.entered)
	select {
	case <-f.resume:
		return f.session, nil
	case <-request.Done():
		return nil, request.Err()
	}
}

func TestCloseDuringOpenCannotLeaveAnActiveSession(t *testing.T) {
	m := newTestManager(t)
	d := ios.DeviceEntry{DeviceID: 1, Properties: ios.DeviceProperties{SerialNumber: "opening-fixture", ConnectionType: "USB"}}
	m.inventory.Replace([]ios.DeviceEntry{d})
	if err := m.reconcile(); err != nil {
		t.Fatal(err)
	}
	p := m.phones[m.identities[d.Properties.SerialNumber]]
	p.binding = "binding"
	usb := &delayedOpenUSB{entered: make(chan struct{}), resume: make(chan struct{}), session: &Session{}}
	m.usb = usb
	ctx, cancel := context.WithTimeout(context.Background(), time.Second)
	defer cancel()
	done := make(chan error, 1)
	go func() {
		_, err := m.open(ctx, &wire.SessionParams{BindingToken: "binding", SessionID: "session", RunID: "run", Access: "observe"})
		done <- err
	}()
	select {
	case <-usb.entered:
	case <-ctx.Done():
		t.Fatal("transport open did not start")
	}
	if err := m.closeSession("binding", "session"); err != nil {
		t.Fatal(err)
	}
	close(usb.resume)
	select {
	case err := <-done:
		if err == nil {
			t.Fatal("canceled native open succeeded")
		}
	case <-ctx.Done():
		t.Fatal("canceled native open did not finish")
	}
	m.mu.Lock()
	active := p.sessionID
	m.mu.Unlock()
	if active != "" {
		t.Fatal("close left an active session")
	}
}

func TestDisplayCapabilitiesFollowServicesOnly(t *testing.T) {
	s := &Session{
		identity: "fixture", announced: true, mediaFactory: func(context.Context, *Session, MediaPipelineConfig) (MediaPipeline, error) {
			return &fixtureMedia{}, nil
		},
		services: ios.RsdHandshakeResponse{Udid: "fixture", Services: map[string]ios.RsdServiceEntry{}},
	}
	for _, name := range []string{deviceInfoService, hidService, pasteboardService, deviceHubAXService, DisplayService} {
		s.services.Services[name] = ios.RsdServiceEntry{Port: 1000}
	}
	caps := s.capabilities()
	if caps.Observe != nil || !developerServicesPresent(s) || caps.Text != nil || caps.Clear != nil || caps.IndexedTargets != nil || caps.LiveVideo != nil || caps.Wake != nil {
		t.Fatalf("present services reported a blocker: %+v", caps)
	}
	delete(s.services.Services, pasteboardService)
	caps = s.capabilities()
	if caps.Text == nil || *caps.Text != wire.ServiceMissing || caps.Clear != nil {
		t.Fatal("missing pasteboard also disabled clear, or text advertised full availability")
	}
	s.mediaFactory = nil
	caps = s.capabilities()
	if caps.Observe == nil || developerServicesPresent(s) || caps.LiveVideo == nil || *caps.LiveVideo != wire.Unsupported {
		t.Fatalf("without media factory, liveVideo should be unsupported, got %+v", caps.LiveVideo)
	}
	unavailableWithMedia := unavailableCapabilities(wire.NotInitialized, true)
	if unavailableWithMedia.LiveVideo == nil || *unavailableWithMedia.LiveVideo != wire.NotInitialized {
		t.Fatalf("with media factory, uninitialized liveVideo should carry link reason, got %+v", unavailableWithMedia.LiveVideo)
	}
	unavailableNoMedia := unavailableCapabilities(wire.NotInitialized, false)
	if unavailableNoMedia.LiveVideo == nil || *unavailableNoMedia.LiveVideo != wire.Unsupported {
		t.Fatalf("without media factory, uninitialized liveVideo should stay unsupported, got %+v", unavailableNoMedia.LiveVideo)
	}
}

func TestSingleFlightEnsureReadySurvivesCallerCancelAndRecoversAfterFailure(t *testing.T) {
	m := newTestManager(t)
	d := ios.DeviceEntry{DeviceID: 1, Properties: ios.DeviceProperties{SerialNumber: "singleflight-fixture", ConnectionType: "USB"}}
	m.inventory.Replace([]ios.DeviceEntry{d})
	if err := m.reconcile(); err != nil {
		t.Fatal(err)
	}
	p := m.phones[m.identities[d.Properties.SerialNumber]]
	p.binding = "binding"
	readySession := &Session{
		identity:  p.identity,
		announced: true,
		services: ios.RsdHandshakeResponse{
			Udid: p.identity,
			Services: map[string]ios.RsdServiceEntry{
				deviceInfoService: {Port: 1000},
				screenshotService: {Port: 1001},
				hidService:        {Port: 1002},
				appService:        {Port: 1003},
				inventoryService:  {Port: 1004},
			},
		},
	}
	usb := &delayedOpenUSB{entered: make(chan struct{}), resume: make(chan struct{}), session: readySession}
	m.usb = usb

	probeCtx, cancelProbe := context.WithCancel(context.Background())
	probeDone := make(chan error, 1)
	go func() { probeDone <- m.probe(probeCtx, "binding") }()
	<-usb.entered

	// Cancel the initial probe caller: the single-flight link attempt must keep running
	// and never poison readinessReason with "cancelled".
	cancelProbe()
	if err := <-probeDone; err == nil {
		t.Fatal("cancelled probe unexpectedly succeeded")
	}
	if got := m.roster().Candidates[0].Capabilities.Observe; got == nil || *got == wire.Cancelled {
		t.Fatalf("cancelled probe poisoned readiness: %v", got)
	}

	// A second caller joins the same in-flight attempt; when it finishes, both caller and roster become ready.
	openDone := make(chan error, 1)
	go func() {
		_, err := m.open(context.Background(), &wire.SessionParams{BindingToken: "binding", SessionID: "s1", RunID: "r1", Access: "control"})
		openDone <- err
	}()
	close(usb.resume)
	if err := <-openDone; err != nil {
		t.Fatalf("open joining single-flight attempt failed: %v", err)
	}
	caps := m.roster().Candidates[0].Capabilities
	if caps.Observe != nil || caps.Act != nil {
		t.Fatalf("expected ready capabilities after single-flight completion, got %+v", caps)
	}
}

type flakyOpenUSB struct {
	fakeUSB
	fail    bool
	session *Session
}

func (f *flakyOpenUSB) Open(_ context.Context, _ context.Context, _ ios.DeviceEntry) (*Session, error) {
	if f.fail {
		return nil, wire.Fail(wire.TunnelFailed)
	}
	return f.session, nil
}

func TestDisplayStartRecoversOnDemandAfterFailedProbe(t *testing.T) {
	ctx := context.Background()
	m := newTestManager(t)
	root, err := os.MkdirTemp("/tmp", "ib-")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(root) })
	m.rootPath = root
	d := ios.DeviceEntry{DeviceID: 1, Properties: ios.DeviceProperties{SerialNumber: "display-recover-fixture", ConnectionType: "USB"}}
	m.inventory.Replace([]ios.DeviceEntry{d})
	if err := m.reconcile(); err != nil {
		t.Fatal(err)
	}
	p := m.phones[m.identities[d.Properties.SerialNumber]]
	p.binding = "binding"
	screen, backend, _ := screenFixture(t)
	screen.backend = &runtimeScreen{fixtureScreen: backend}
	readySession := &Session{
		identity:  p.identity,
		announced: true,
		screen:    screen,
		services: ios.RsdHandshakeResponse{
			Udid: p.identity,
			Services: map[string]ios.RsdServiceEntry{
				deviceInfoService: {Port: 1000},
				screenshotService: {Port: 1001},
				hidService:        {Port: 1002},
				appService:        {Port: 1003},
				inventoryService:  {Port: 1004},
				DisplayService:    {Port: 1005},
			},
		},
	}
	usb := &flakyOpenUSB{fail: true, session: readySession}
	m.usb = usb
	m.SetDisplayBackend(func(_ context.Context, _ *Session, cfg MediaPipelineConfig) (MediaPipeline, error) {
		return &fixtureMedia{cfg: cfg}, nil
	}, nil, func(wire.DisplayStateEvent) {})

	// Initial probe fails transiently; liveVideo stays non-"unsupported" so Live View can retry on demand.
	if err := m.probe(ctx, "binding"); err == nil {
		t.Fatal("expected initial probe failure")
	}
	failedCaps := m.roster().Candidates[0].Capabilities
	if failedCaps.Observe == nil || *failedCaps.Observe != wire.TunnelFailed {
		t.Fatalf("expected tunnel-failed observe capability, got %+v", failedCaps.Observe)
	}
	if failedCaps.LiveVideo == nil || *failedCaps.LiveVideo != wire.TunnelFailed {
		t.Fatalf("expected tunnel-failed (not unsupported) liveVideo capability, got %+v", failedCaps.LiveVideo)
	}

	// Phone becomes reachable; display.start heals via ensureReady and publishes ready capabilities.
	usb.fail = false
	ref := wire.DisplayRef{BindingToken: "binding", NativeEpoch: p.epoch, StreamID: "dsp_c2a11f7c-8568-4d02-80ec-754ae26bb151"}
	if _, err := m.displayOperation(ctx, "display.start", &wire.DisplayStartParams{DisplayRef: ref, MaxLongSide: 1280, MaxFPS: 30}); err != nil {
		t.Fatalf("display.start failed to recover after failed probe: %v", err)
	}
	defer func() { _, _ = m.displayOperation(ctx, "display.stop", &ref) }()
	recoveredCaps := m.roster().Candidates[0].Capabilities
	if recoveredCaps.Observe != nil || recoveredCaps.Act != nil || recoveredCaps.LiveVideo != nil {
		t.Fatalf("expected all capabilities ready after display.start recovery, got %+v", recoveredCaps)
	}
}

type countingOpenUSB struct {
	fakeUSB
	entered chan struct{}
	resume  chan struct{}
	opens   int
	session *Session
}

func (c *countingOpenUSB) Open(_ context.Context, _ context.Context, _ ios.DeviceEntry) (*Session, error) {
	c.opens++
	if c.opens == 1 {
		close(c.entered)
	}
	<-c.resume
	return c.session, nil
}

func TestEnsureTransportSingleFlightsConcurrentCallers(t *testing.T) {
	m := newTestManager(t)
	d := ios.DeviceEntry{DeviceID: 1, Properties: ios.DeviceProperties{SerialNumber: "transport-sf-fixture", ConnectionType: "USB"}}
	m.inventory.Replace([]ios.DeviceEntry{d})
	if err := m.reconcile(); err != nil {
		t.Fatal(err)
	}
	p := m.phones[m.identities[d.Properties.SerialNumber]]
	p.binding = "binding"
	readySession := &Session{
		identity:  p.identity,
		announced: true,
		services: ios.RsdHandshakeResponse{
			Udid: p.identity,
			Services: map[string]ios.RsdServiceEntry{
				deviceInfoService: {Port: 1000},
				screenshotService: {Port: 1001},
				hidService:        {Port: 1002},
			},
		},
	}
	usb := &countingOpenUSB{entered: make(chan struct{}), resume: make(chan struct{}), session: readySession}
	m.usb = usb

	probeDone := make(chan error, 1)
	go func() { probeDone <- m.probe(context.Background(), "binding") }()
	<-usb.entered

	transportDone := make(chan *Session, 1)
	go func() {
		s, err := m.ensureTransport(context.Background(), p)
		if err != nil {
			t.Errorf("concurrent ensureTransport failed: %v", err)
		}
		transportDone <- s
	}()
	// Give the second caller a moment to join the in-flight attempt.
	time.Sleep(10 * time.Millisecond)
	close(usb.resume)

	if err := <-probeDone; err != nil {
		t.Fatalf("probe failed: %v", err)
	}
	if s := <-transportDone; s != readySession {
		t.Fatalf("expected shared session %p, got %p", readySession, s)
	}
	if usb.opens != 1 {
		t.Fatalf("expected single-flight transport open (opens=1), got %d", usb.opens)
	}
}
