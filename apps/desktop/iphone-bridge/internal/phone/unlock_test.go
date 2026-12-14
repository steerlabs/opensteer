package phone

import (
	"context"
	"encoding/json"
	"strings"
	"testing"
	"time"

	"github.com/danielpaulus/go-ios/ios"
	"github.com/steerlabs/opensteer/iphone-bridge/internal/wire"
)

type unlockSimBackend struct {
	*fixtureScreen
	passcode             string
	requireReturn        bool
	promptVisible        bool
	swipedUp             bool
	unlockOnWake         bool
	unlockOnSwipe        bool
	ownerUnlockAfterKeys int
	lockUnknownAfterKeys int
	typed                string
	sawReturn            bool
	sawSpace             bool
	keyDowns             []uint64
	passcodeKeyDowns     int
	foregroundKeyDowns   int
}

func (b *unlockSimBackend) State(ctx context.Context) (DeviceState, error) {
	return b.fixtureScreen.State(ctx)
}

func (b *unlockSimBackend) AX(ctx context.Context) (AXSnapshot, error) {
	if b.promptVisible && b.state.Lock == "locked" {
		return AXSnapshot{
			Nodes: []AXNode{
				{NodeID: "n1", Role: "other", Label: "Touch ID or Enter Passcode", Editable: "no", Secure: "no"},
				{NodeID: "n2", Role: "textField", Label: "", Editable: "yes", Secure: "yes"},
			},
			Coverage: AXCoverage{CoordinateSpace: "unqualified", Status: "partial", Reason: "quiet-window"},
		}, nil
	}
	return AXSnapshot{
		Nodes:    []AXNode{{NodeID: "n1", Role: "other", Label: "Swipe up to unlock", Editable: "no", Secure: "no"}},
		Coverage: AXCoverage{CoordinateSpace: "unqualified", Status: "partial", Reason: "quiet-window"},
	}, nil
}

func (b *unlockSimBackend) HID(ctx context.Context) (xpcChannel, error) {
	return &unlockSimChannel{sim: b}, nil
}

type unlockSimChannel struct {
	sim         *unlockSimBackend
	shift       bool
	cmd         bool
	selectedAll bool
	closed      bool
}

func (c *unlockSimChannel) Send(msg map[string]interface{}, _ ...uint32) error {
	c.sim.channel.sent = append(c.sim.channel.sent, msg)
	feature, _ := msg["featureIdentifier"].(string)
	payload, _ := msg["payload"].(map[string]interface{})
	switch feature {
	case "com.apple.coredevice.feature.remote.hid.button":
		usage, _ := payload["usageCode"].(uint64)
		state, _ := payload["state"].(uint64)
		if usage == 0x30 && state == 2 && c.sim.state.Display == "off" {
			c.sim.state.Display = "on"
			if c.sim.unlockOnWake {
				c.sim.state.Lock = "unlocked"
			}
		}
	case "com.apple.coredevice.feature.remote.hid.digitizer":
		eventType, _ := payload["eventType"].(uint64)
		if eventType == 2 && c.sim.state.Lock == "locked" && c.sim.state.Display == "on" {
			c.sim.swipedUp = true
			if c.sim.unlockOnSwipe {
				c.sim.state.Lock = "unlocked"
			}
		}
	case "com.apple.coredevice.feature.remote.hid.keyboard":
		usage, _ := payload["usageCode"].(uint64)
		state, _ := payload["state"].(uint64)
		if usage == 0xe1 {
			c.shift = state == 1
			return nil
		}
		if usage == 0xe3 {
			c.cmd = state == 1
			return nil
		}
		if state != 1 {
			return nil
		}
		c.sim.keyDowns = append(c.sim.keyDowns, usage)
		if c.cmd && usage == 0x04 {
			if c.sim.promptVisible && c.sim.state.Lock == "locked" && c.sim.requireReturn {
				c.selectedAll = true
			}
			return nil
		}
		if usage == 0x2a {
			if c.sim.promptVisible && c.sim.state.Lock == "locked" {
				if c.selectedAll {
					c.sim.typed = ""
					c.selectedAll = false
				} else if len(c.sim.typed) > 0 {
					c.sim.typed = c.sim.typed[:len(c.sim.typed)-1]
				}
			}
			return nil
		}
		if usage == 0x2c && !c.sim.promptVisible && c.sim.swipedUp && c.sim.state.Lock == "locked" {
			c.sim.sawSpace = true
			c.sim.promptVisible = true
			return nil
		}
		if usage == 0x28 {
			c.sim.sawReturn = true
			if c.sim.promptVisible && c.sim.typed == c.sim.passcode {
				c.sim.state.Lock = "unlocked"
				c.sim.promptVisible = false
			}
			return nil
		}
		if c.sim.state.Lock == "unlocked" {
			c.sim.foregroundKeyDowns++
			return nil
		}
		if c.sim.promptVisible && c.sim.state.Lock == "locked" {
			if ch, ok := usageToASCII(usage, c.shift); ok {
				c.sim.passcodeKeyDowns++
				c.selectedAll = false
				c.sim.typed += string(ch)
				if c.sim.ownerUnlockAfterKeys > 0 && c.sim.passcodeKeyDowns == c.sim.ownerUnlockAfterKeys {
					c.sim.state.Lock = "unlocked"
					c.sim.promptVisible = false
					return nil
				}
				if c.sim.lockUnknownAfterKeys > 0 && c.sim.passcodeKeyDowns == c.sim.lockUnknownAfterKeys {
					c.sim.state.Lock = "unknown"
					return nil
				}
				if !c.sim.requireReturn && len(c.sim.typed) == len(c.sim.passcode) {
					if c.sim.typed == c.sim.passcode {
						c.sim.state.Lock = "unlocked"
						c.sim.promptVisible = false
					} else {
						c.sim.typed = ""
					}
				}
			}
		}
	}
	return nil
}
func (c *unlockSimChannel) ReceiveOnServerClientStream() (map[string]interface{}, error) {
	return nil, nil
}
func (c *unlockSimChannel) Close() error { c.closed = true; return nil }

func usageToASCII(usage uint64, shift bool) (byte, bool) {
	if usage >= 4 && usage <= 29 {
		if shift {
			return byte('A' + usage - 4), true
		}
		return byte('a' + usage - 4), true
	}
	const plain = "1234567890-=[]\\;'`,./"
	const shifted = "!@#$%^&*()_+{}|:\"~<>?"
	usages := [...]uint64{0x1e, 0x1f, 0x20, 0x21, 0x22, 0x23, 0x24, 0x25, 0x26, 0x27, 0x2d, 0x2e, 0x2f, 0x30, 0x31, 0x33, 0x34, 0x35, 0x36, 0x37, 0x38}
	for i, u := range usages {
		if u == usage {
			if shift {
				return shifted[i], true
			}
			return plain[i], true
		}
	}
	if usage == 0x2c {
		return ' ', true
	}
	return 0, false
}

func TestUnlockFromDarkLockedScreen(t *testing.T) {
	ctx := context.Background()
	s, base, _ := screenFixture(t)
	defer s.close()
	base.state.Lock, base.state.Display = "locked", "off"
	sim := &unlockSimBackend{fixtureScreen: base, passcode: "123456"}
	s.backend = sim

	res, err := s.unlock(ctx, "123456", okay, noWait)
	if err != nil {
		t.Fatalf("unexpected unlock error: %v", err)
	}
	perf := res.(PerformResult)
	if perf.Effect != "submitted" || perf.CompletedSteps != 1 || !perf.ObservationRequired {
		t.Fatalf("unexpected result: %+v", perf)
	}
	if base.state.Lock != "unlocked" || base.state.Display != "on" {
		t.Fatalf("expected unlocked and awake, got %+v", base.state)
	}
	if !sim.swipedUp || !sim.sawSpace || sim.sawReturn {
		t.Fatalf("expected swipe-up + Space without Return, got swipe=%v space=%v return=%v", sim.swipedUp, sim.sawSpace, sim.sawReturn)
	}
}

func TestUnlockSkipsSwipeWhenPromptAlreadyVisible(t *testing.T) {
	ctx := context.Background()
	s, base, _ := screenFixture(t)
	defer s.close()
	base.state.Lock, base.state.Display = "locked", "on"
	sim := &unlockSimBackend{fixtureScreen: base, passcode: "654321", promptVisible: true}
	s.backend = sim

	if _, err := s.unlock(ctx, "654321", okay, noWait); err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if sim.swipedUp || sim.sawSpace {
		t.Fatalf("should not swipe or press Space when passcode prompt is already visible")
	}
	if base.state.Lock != "unlocked" {
		t.Fatalf("expected unlocked")
	}
}

func TestUnlockAlphanumericSendsReturn(t *testing.T) {
	ctx := context.Background()
	s, base, _ := screenFixture(t)
	defer s.close()
	base.state.Lock, base.state.Display = "locked", "on"
	sim := &unlockSimBackend{fixtureScreen: base, passcode: "Ab12!", requireReturn: true, promptVisible: true}
	s.backend = sim

	if _, err := s.unlock(ctx, "Ab12!", okay, noWait); err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if !sim.sawReturn || base.state.Lock != "unlocked" {
		t.Fatalf("expected Return to unlock alphanumeric passcode: sawReturn=%v lock=%s", sim.sawReturn, base.state.Lock)
	}
}

func TestUnlockRejectsWrongPasscodeOnceWithoutRetry(t *testing.T) {
	ctx := context.Background()
	s, base, _ := screenFixture(t)
	defer s.close()
	base.state.Lock, base.state.Display = "locked", "on"
	sim := &unlockSimBackend{fixtureScreen: base, passcode: "123456", promptVisible: true}
	s.backend = sim

	_, err := s.unlock(ctx, "999999", okay, noWait)
	failure(t, err, wire.PasscodeRejected, "submitted")
	if base.state.Lock != "locked" {
		t.Fatalf("expected phone to remain locked")
	}
	if sim.passcodeKeyDowns != 6 {
		t.Fatalf("expected exactly 6 passcode key presses (single attempt), got %d", sim.passcodeKeyDowns)
	}
}

func TestUnlockDoesNotTypeIfUnlockedDuringWakeOrSwipe(t *testing.T) {
	for _, tc := range []struct {
		name          string
		display       string
		unlockOnWake  bool
		unlockOnSwipe bool
	}{
		{"unlocked-on-wake", "off", true, false},
		{"unlocked-on-swipe", "on", false, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			ctx := context.Background()
			s, base, _ := screenFixture(t)
			defer s.close()
			base.state.Lock, base.state.Display = "locked", tc.display
			sim := &unlockSimBackend{
				fixtureScreen: base,
				passcode:      "123456",
				unlockOnWake:  tc.unlockOnWake,
				unlockOnSwipe: tc.unlockOnSwipe,
			}
			s.backend = sim

			if _, err := s.unlock(ctx, "123456", okay, noWait); err != nil {
				t.Fatalf("unexpected error: %v", err)
			}
			if len(sim.keyDowns) != 0 {
				t.Fatalf("passcode keys must never be typed once unlocked; got %d key presses", len(sim.keyDowns))
			}
		})
	}
}

func TestUnlockAlreadyUnlockedIsIdempotent(t *testing.T) {
	ctx := context.Background()
	s, base, _ := screenFixture(t)
	defer s.close()
	base.state.Lock, base.state.Display = "unlocked", "on"
	sim := &unlockSimBackend{fixtureScreen: base, passcode: "123456"}
	s.backend = sim

	res, err := s.unlock(ctx, "123456", okay, noWait)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	perf := res.(PerformResult)
	if perf.Effect != "not-started" || perf.CompletedSteps != 1 {
		t.Fatalf("unexpected result: %+v", perf)
	}
	if len(base.channel.sent) != 0 {
		t.Fatalf("expected zero HID events when already unlocked and awake")
	}
}

func TestUnlockUnknownLockStateFailsClosed(t *testing.T) {
	ctx := context.Background()
	s, base, _ := screenFixture(t)
	defer s.close()
	base.state.Lock, base.state.Display = "unknown", "on"
	sim := &unlockSimBackend{fixtureScreen: base, passcode: "123456"}
	s.backend = sim

	_, err := s.unlock(ctx, "123456", okay, noWait)
	failure(t, err, wire.LockUnknown, "not-started")
	if len(base.channel.sent) != 0 {
		t.Fatalf("expected zero HID events when lock state is unknown")
	}
}

func TestUnlockWireValidation(t *testing.T) {
	for _, bad := range []string{"", "123\n456", "1234\x00", "é12345", string(make([]byte, 65))} {
		raw := []byte(`{"kind":"request","protocolVersion":1,"id":1,"timeoutMs":10000,"method":"phone.unlock","params":{"bindingToken":"b1","sessionId":"s1","nativeEpoch":1,"passcode":` + jsonQuote(bad) + `}}`)
		if _, err := wire.DecodeRequest(raw); err == nil {
			t.Fatalf("expected bad passcode %q to fail wire validation", bad)
		}
	}
	good := []byte(`{"kind":"request","protocolVersion":1,"id":1,"timeoutMs":10000,"method":"phone.unlock","params":{"bindingToken":"b1","sessionId":"s1","nativeEpoch":1,"passcode":"123456"}}`)
	req, err := wire.DecodeRequest(good)
	if err != nil {
		t.Fatalf("expected valid passcode request to decode: %v", err)
	}
	p, err := wire.Params(req)
	if err != nil {
		t.Fatalf("expected valid unlock params: %v", err)
	}
	if up, ok := p.(*wire.UnlockParams); !ok || up.Passcode != "123456" {
		t.Fatalf("unexpected decoded unlock params: %#v", p)
	}
	_ = time.Second
}

// End-to-end integration of unlock (PR 2) + displayservice snapshot capture (PR 1)
// when Live View is closed: wakes dark locked phone, unlocks via HID keyboard, and
// immediately observes fresh pixels via SnapshotOnly displayservice without ever
// calling the crashing PNG screencaptureservice.
func TestUnlockThenObserveWithoutViewerUsesDisplaySnapshot(t *testing.T) {
	ctx := context.Background()
	s, base, p := screenFixture(t)
	defer s.close()
	base.state.Lock, base.state.Display, base.state.DisplayID = "locked", "off", 2
	sim := &unlockSimBackend{fixtureScreen: base, passcode: "123456"}
	s.backend = sim

	cold := &observationPipeline{}
	session := &Session{
		screen:    s,
		announced: true,
		services: ios.RsdHandshakeResponse{Services: map[string]ios.RsdServiceEntry{
			DisplayService: {Port: 1234}, screenshotService: {Port: 1235}, deviceInfoService: {Port: 1236}, hidService: {Port: 1237},
		}},
	}
	session.mediaFactory = func(_ context.Context, native *Session, cfg MediaPipelineConfig) (MediaPipeline, error) {
		if native != session || !cfg.SnapshotOnly || cfg.DisplayID != 2 {
			t.Fatalf("unexpected snapshot config: %+v", cfg)
		}
		return cold, nil
	}
	s.native = session

	include := true
	beforeObs, err := s.observe(ctx, &wire.ObserveParams{ScreenRef: p.ScreenRef, IncludeScreenshot: &include}, okay)
	if err != nil {
		t.Fatalf("initial observe failed: %v", err)
	}
	if status, ok := beforeObs.(*ScreenStatus); !ok || status.Reason != wire.PhoneLocked {
		t.Fatalf("expected locked status before unlock, got %#v", beforeObs)
	}
	if base.captures != 0 || cold.starts != 0 {
		t.Fatalf("no capture may run while locked: png=%d display=%d", base.captures, cold.starts)
	}

	if _, err := s.unlock(ctx, "123456", okay, noWait); err != nil {
		t.Fatalf("unlock failed: %v", err)
	}

	afterObs, err := s.observe(ctx, &wire.ObserveParams{ScreenRef: p.ScreenRef, IncludeScreenshot: &include}, okay)
	if err != nil {
		t.Fatalf("post-unlock observe failed: %v", err)
	}
	obs, ok := afterObs.(*Observation)
	if !ok || obs.State.Lock != "unlocked" || obs.Screenshot == nil {
		t.Fatalf("expected unlocked observation with screenshot, got %#v", afterObs)
	}
	if base.captures != 0 {
		t.Fatalf("must not fall back to PNG screenshot service; got %d png captures", base.captures)
	}
	if cold.starts != 1 || cold.stops != 1 {
		t.Fatalf("expected one clean SnapshotOnly display capture, got starts=%d stops=%d", cold.starts, cold.stops)
	}
}

// End-to-end integration of unlock (PR 2) + shielded Live View (PR 1):
// unlock lifts the lock privacy shield and advances lastInput via markInputComplete,
// so the post-unlock observe requires pixels captured at or after unlock completed.
func TestUnlockThenObserveWithShieldedViewerWaitsForFreshPostUnlockFrame(t *testing.T) {
	ctx := context.Background()
	s, base, p := screenFixture(t)
	defer s.close()
	base.state.Lock, base.state.Display, base.state.DisplayID = "locked", "on", 2
	sim := &unlockSimBackend{fixtureScreen: base, passcode: "123456", promptVisible: true}
	s.backend = sim

	var seenSince time.Time
	viewer := attachCaptureViewer(s, p)
	s.display.hidden, s.display.reason = "protected", "locked-screen"
	viewer.wait = func(_ context.Context, since time.Time) (*MediaFrame, bool) {
		seenSince = since
		now := time.Now()
		if now.Before(since) {
			now = since
		}
		return &MediaFrame{DisplayID: 2, Width: 100, Height: 200, CapturedAt: now, RGBA: make([]byte, 100*200*4)}, true
	}

	beforeUnlock := time.Now()
	if _, err := s.unlock(ctx, "123456", okay, noWait); err != nil {
		t.Fatalf("unlock failed: %v", err)
	}
	if s.display.hidden != "" {
		t.Fatalf("expected viewer privacy shield to lift after unlock, still hidden=%q reason=%q", s.display.hidden, s.display.reason)
	}

	include := true
	afterObs, err := s.observe(ctx, &wire.ObserveParams{ScreenRef: p.ScreenRef, IncludeScreenshot: &include}, okay)
	if err != nil {
		t.Fatalf("post-unlock observe failed: %v", err)
	}
	if obs, ok := afterObs.(*Observation); !ok || obs.Screenshot == nil {
		t.Fatalf("expected unlocked observation from viewer, got %#v", afterObs)
	}
	if seenSince.Before(beforeUnlock) {
		t.Fatalf("post-unlock observe accepted pre-unlock frame threshold: since=%v beforeUnlock=%v", seenSince, beforeUnlock)
	}
	if base.captures != 0 {
		t.Fatalf("viewer capture must not touch PNG service: got %d", base.captures)
	}
}

func TestUnlockCapabilitySerializesExplicitNull(t *testing.T) {
	session := &Session{
		announced: true,
		identity:  "test-udid",
		services: ios.RsdHandshakeResponse{
			Udid: "test-udid",
			Services: map[string]ios.RsdServiceEntry{
				DisplayService:    {Port: 1234},
				deviceInfoService: {Port: 1236},
				hidService:        {Port: 1237},
			},
		},
	}
	caps := session.capabilities()
	raw, err := json.Marshal(caps)
	if err != nil {
		t.Fatalf("marshal capabilities: %v", err)
	}
	if !strings.Contains(string(raw), `"unlock":null`) {
		t.Fatalf("expected supported unlock capability to serialize as explicit null, got %s", string(raw))
	}
}

func TestUnlockUnknownPostSubmitStateReturnsOutcomeUnknown(t *testing.T) {
	ctx := context.Background()
	s, base, _ := screenFixture(t)
	defer s.close()
	base.state.Lock, base.state.Display = "locked", "on"
	sim := &unlockSimBackend{fixtureScreen: base, passcode: "123456", promptVisible: true}
	// Simulate lock state becoming unreadable after submitting digits.
	s.backend = &unknownAfterKeysBackend{unlockSimBackend: sim}

	_, err := s.unlock(ctx, "123456", okay, noWait)
	failure(t, err, wire.OutcomeUnknown, "submitted")
}

type unknownAfterKeysBackend struct {
	*unlockSimBackend
}

func (b *unknownAfterKeysBackend) State(ctx context.Context) (DeviceState, error) {
	st, err := b.unlockSimBackend.State(ctx)
	if b.passcodeKeyDowns >= 6 {
		st.Lock = "unknown"
	}
	return st, err
}

func TestUnlockClearsPreFilledPasscodePrompt(t *testing.T) {
	for _, tc := range []struct {
		name          string
		passcode      string
		prefilled     string
		requireReturn bool
	}{
		{"numeric-prefilled", "123456", "99", false},
		{"alphanumeric-prefilled", "Ab12!", "wrongprefix1234567890", true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			ctx := context.Background()
			s, base, _ := screenFixture(t)
			defer s.close()
			base.state.Lock, base.state.Display = "locked", "on"
			sim := &unlockSimBackend{
				fixtureScreen: base,
				passcode:      tc.passcode,
				requireReturn: tc.requireReturn,
				promptVisible: true,
				typed:         tc.prefilled,
			}
			s.backend = sim

			if _, err := s.unlock(ctx, tc.passcode, okay, noWait); err != nil {
				t.Fatalf("expected unlock to clear pre-filled prompt and succeed, got %v", err)
			}
			if base.state.Lock != "unlocked" {
				t.Fatalf("expected phone unlocked after clearing pre-filled prompt")
			}
			if sim.passcodeKeyDowns != len(tc.passcode) {
				t.Fatalf("expected single passcode submission (%d keys), got %d", len(tc.passcode), sim.passcodeKeyDowns)
			}
		})
	}
}

func TestUnlockStopsTypingImmediatelyIfOwnerUnlocksOrLockBecomesUnknownMidEntry(t *testing.T) {
	t.Run("owner-unlocks-mid-entry", func(t *testing.T) {
		ctx := context.Background()
		s, base, _ := screenFixture(t)
		defer s.close()
		base.state.Lock, base.state.Display = "locked", "on"
		sim := &unlockSimBackend{
			fixtureScreen:        base,
			passcode:             "123456",
			promptVisible:        true,
			ownerUnlockAfterKeys: 2,
		}
		s.backend = sim

		res, err := s.unlock(ctx, "123456", okay, noWait)
		if err != nil {
			t.Fatalf("expected clean early success when owner unlocks mid-entry, got %v", err)
		}
		if perf := res.(PerformResult); perf.CompletedSteps != 1 {
			t.Fatalf("unexpected result: %+v", perf)
		}
		if sim.passcodeKeyDowns != 2 {
			t.Fatalf("expected typing to stop after 2 keys once unlocked, sent %d", sim.passcodeKeyDowns)
		}
		if sim.foregroundKeyDowns != 0 {
			t.Fatalf("remaining passcode keys must never be typed into the foreground app; leaked %d", sim.foregroundKeyDowns)
		}
	})

	t.Run("lock-unknown-mid-entry", func(t *testing.T) {
		ctx := context.Background()
		s, base, _ := screenFixture(t)
		defer s.close()
		base.state.Lock, base.state.Display = "locked", "on"
		sim := &unlockSimBackend{
			fixtureScreen:        base,
			passcode:             "123456",
			promptVisible:        true,
			lockUnknownAfterKeys: 2,
		}
		s.backend = sim

		_, err := s.unlock(ctx, "123456", okay, noWait)
		failure(t, err, wire.OutcomeUnknown, "submitted")
		if sim.passcodeKeyDowns != 2 {
			t.Fatalf("expected typing to stop after 2 keys once lock state became unknown, sent %d", sim.passcodeKeyDowns)
		}
	})
}

func jsonQuote(s string) string {
	b := make([]byte, 0, len(s)+2)
	b = append(b, '"')
	for i := 0; i < len(s); i++ {
		switch s[i] {
		case '"', '\\':
			b = append(b, '\\', s[i])
		case '\n':
			b = append(b, '\\', 'n')
		case 0:
			b = append(b, '\\', 'u', '0', '0', '0', '0')
		default:
			b = append(b, s[i])
		}
	}
	b = append(b, '"')
	return string(b)
}
