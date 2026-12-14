package phone

import (
	"context"
	"time"

	"github.com/steerlabs/opensteer/iphone-bridge/internal/wire"
)

const (
	unlockPromptSettle    = 600 * time.Millisecond
	unlockClearSpacing    = 25 * time.Millisecond
	unlockClearBackspaces = 8
	unlockKeySpacing      = 80 * time.Millisecond
	unlockPollInterval    = 200 * time.Millisecond
	unlockPollAttempts    = 10
	unlockReturnPolls     = 8
	unlockFinalSettle     = 250 * time.Millisecond
	unlockAXProbeBudget   = 1500 * time.Millisecond
)

func isAutoSubmitNumericPasscode(passcode string) bool {
	if len(passcode) != 4 && len(passcode) != 6 {
		return false
	}
	for i := 0; i < len(passcode); i++ {
		if passcode[i] < '0' || passcode[i] > '9' {
			return false
		}
	}
	return true
}

func passcodeChords(passcode string) ([][]uint64, bool) {
	if len(passcode) < 1 || len(passcode) > 64 {
		return nil, false
	}
	chords := make([][]uint64, len(passcode))
	for i := 0; i < len(passcode); i++ {
		if passcode[i] < 0x20 || passcode[i] > 0x7e {
			return nil, false
		}
		keys, ok := keyChord(passcode[i:i+1], nil)
		if !ok {
			return nil, false
		}
		chords[i] = keys
	}
	return chords, true
}

func (s *screenSession) hasPasscodePrompt(ctx context.Context, state DeviceState) bool {
	axCtx, cancel := context.WithTimeout(ctx, unlockAXProbeBudget)
	defer cancel()
	var snapshot AXSnapshot
	var err error
	if backend, ok := s.backend.(interface {
		AXForDisplay(context.Context, DeviceState) (AXSnapshot, error)
	}); ok {
		snapshot, err = backend.AXForDisplay(axCtx, state)
	} else {
		snapshot, err = s.backend.AX(axCtx)
	}
	if err != nil {
		return false
	}
	for _, node := range snapshot.Nodes {
		if node.Role == "textField" && node.Editable == "yes" && node.Secure == "yes" {
			return true
		}
	}
	return false
}

// unlock wakes the iPhone if dark, reveals the iOS passcode entry prompt, and
// submits the owner-supplied passcode once over CoreDevice Indigo HID keyboard.
// It never retries on rejection and never logs passcode contents.
func (s *screenSession) unlock(ctx context.Context, passcode string, guard func() error, wait pause) (interface{}, error) {
	ctx, finish, err := s.begin(ctx)
	if err != nil {
		return nil, err
	}
	defer finish()

	chords, ok := passcodeChords(passcode)
	if !ok {
		return nil, wire.Fail(wire.UnsupportedText)
	}
	check := func() error {
		if err := ctx.Err(); err != nil {
			return Classify(err, wire.Cancelled)
		}
		return guard()
	}
	if err := check(); err != nil {
		return nil, err
	}

	s.mu.Lock()
	s.observation = nil
	s.wakeRef = nil
	s.mu.Unlock()

	result := PerformResult{Effect: "not-started", ObservationRequired: true}
	defer s.markInputComplete()
	fail := func(err error) (interface{}, error) {
		f := Classify(err, wire.NativeServiceFailed)
		if f.Effect == "not-started" {
			f = &wire.Failure{Code: f.Code, Effect: result.Effect}
		}
		f.CompletedSteps = result.CompletedSteps
		return nil, f
	}

	if s.ownerInputHeld() {
		return fail(wire.Fail(wire.PhoneInUse))
	}

	readState := func() (DeviceState, error) {
		sample := s.privacySample()
		state, err := s.backend.State(ctx)
		if err != nil {
			s.hideDisplay("protected", "target-unavailable")
			return DeviceState{}, err
		}
		if state.screenBlocker() != "" {
			s.applyPrivacySample(state, nil, false, &sample)
		} else {
			f, fgKnown := s.foregroundChecked(ctx)
			s.applyPrivacySample(state, f, fgKnown, &sample)
		}
		return state, nil
	}

	state, err := readState()
	if err != nil {
		return fail(err)
	}
	if state.Lock == "unknown" {
		return fail(wire.Fail(wire.LockUnknown))
	}
	if state.Display == "unknown" {
		return fail(wire.Fail(wire.DisplayUnknown))
	}
	if state.Lock == "unlocked" {
		if state.Display == "off" {
			if err := s.setPower(ctx, state, "wake", check, wait); err != nil {
				return fail(err)
			}
			result.Effect = "submitted"
		}
		result.CompletedSteps = 1
		return result, nil
	}

	// Step 1: wake the display if dark.
	if state.Display == "off" {
		if err := s.setPower(ctx, state, "wake", check, wait); err != nil {
			return fail(err)
		}
		result.Effect = "submitted"
		state, err = readState()
		if err != nil {
			return fail(err)
		}
		if state.Lock == "unlocked" {
			result.CompletedSteps = 1
			return result, nil
		}
		if state.Lock != "locked" {
			return fail(wire.Fail(wire.LockUnknown))
		}
		if state.Display != "on" {
			return fail(wire.Fail(wire.WakeRequired))
		}
	}

	// Step 2: reveal the passcode entry screen if not already visible, or clear
	// any pre-entered digits/characters if a passcode prompt was already open.
	// On iOS, bottom-edge swipe-up opens the biometric/passcode flow, and
	// Space (0x2c) switches from Touch ID / Face ID prompt to Enter Passcode.
	if s.hasPasscodePrompt(ctx, state) {
		clearChords := make([][]uint64, 0, 1+unlockClearBackspaces)
		clearChords = append(clearChords, []uint64{0xe3, 0x04}) // Command+A clears alphanumeric prompts
		for i := 0; i < unlockClearBackspaces; i++ {
			clearChords = append(clearChords, []uint64{0x2a}) // Backspace clears numeric digits; no-op when empty
		}
		for i, clearKeys := range clearChords {
			if i > 0 {
				if err := wait(ctx, unlockClearSpacing); err != nil {
					return fail(submittedError(err))
				}
			}
			if s.ownerInputHeld() {
				return fail(wire.Fail(wire.PhoneInUse))
			}
			cur, stateErr := readState()
			if stateErr != nil {
				return fail(stateErr)
			}
			if cur.Lock == "unlocked" {
				_ = wait(ctx, unlockFinalSettle)
				result.CompletedSteps = 1
				return result, nil
			}
			if cur.Lock != "locked" {
				return fail(wire.Fail(wire.LockUnknown))
			}
			if cur.Display != "on" {
				return fail(wire.Fail(wire.WakeRequired))
			}
			if err := s.withInput(ctx, func(c xpcChannel) error {
				return keyboardChord(ctx, c, clearKeys, check)
			}); err != nil {
				return fail(err)
			}
			result.Effect = "submitted"
		}
	} else {
		if err := check(); err != nil {
			return fail(err)
		}
		if s.ownerInputHeld() {
			return fail(wire.Fail(wire.PhoneInUse))
		}
		rot := 0
		if state.Rotation != nil {
			rot = *state.Rotation
		}
		g := Geometry{Width: 2, Height: 2, Rotation: &rot, DisplayID: state.DisplayID}
		if err := s.withInput(ctx, func(c xpcChannel) error {
			return displayGesture(ctx, c, g, wire.Point{X: 0.5, Y: 0.99}, wire.Point{X: 0.5, Y: 0.25}, "bottom", check, wait)
		}); err != nil {
			return fail(err)
		}
		result.Effect = "submitted"
		if err := wait(ctx, unlockPromptSettle); err != nil {
			return fail(err)
		}
		state, err = readState()
		if err != nil {
			return fail(err)
		}
		if state.Lock == "unlocked" {
			_ = wait(ctx, unlockFinalSettle)
			result.CompletedSteps = 1
			return result, nil
		}
		if state.Lock != "locked" {
			return fail(wire.Fail(wire.LockUnknown))
		}
		if state.Display != "on" {
			return fail(wire.Fail(wire.WakeRequired))
		}
		if !s.hasPasscodePrompt(ctx, state) {
			if err := check(); err != nil {
				return fail(err)
			}
			if s.ownerInputHeld() {
				return fail(wire.Fail(wire.PhoneInUse))
			}
			if err := s.withInput(ctx, func(c xpcChannel) error {
				return keyboardChord(ctx, c, []uint64{0x2c}, check)
			}); err != nil {
				return fail(err)
			}
			if err := wait(ctx, unlockPromptSettle); err != nil {
				return fail(err)
			}
		}
	}

	// Step 3: final lock-state fence immediately before sending passcode keys.
	// Never type a passcode if the owner unlocked the phone in the meantime.
	state, err = readState()
	if err != nil {
		return fail(err)
	}
	if state.Lock == "unlocked" {
		_ = wait(ctx, unlockFinalSettle)
		result.CompletedSteps = 1
		return result, nil
	}
	if state.Lock != "locked" {
		return fail(wire.Fail(wire.LockUnknown))
	}
	if state.Display != "on" {
		return fail(wire.Fail(wire.WakeRequired))
	}
	if s.ownerInputHeld() {
		return fail(wire.Fail(wire.PhoneInUse))
	}
	if err := check(); err != nil {
		return fail(err)
	}

	// Step 4: submit the passcode once via Indigo HID keyboard.
	// Re-verify lock state before each subsequent key (outside s.withInput so
	// inputMu and displayMu are never nested) so if the owner unlocks the phone
	// mid-entry, remaining characters are never typed into the foreground app.
	unlockedEarly := false
	for i, keys := range chords {
		if i > 0 {
			if err := wait(ctx, unlockKeySpacing); err != nil {
				return fail(submittedError(err))
			}
			if s.ownerInputHeld() {
				return fail(&wire.Failure{Code: wire.PhoneInUse, Effect: "submitted"})
			}
			cur, stateErr := readState()
			if stateErr != nil {
				return fail(submittedError(stateErr))
			}
			if cur.Lock == "unlocked" {
				unlockedEarly = true
				break
			}
			if cur.Lock != "locked" {
				return fail(&wire.Failure{Code: wire.OutcomeUnknown, Effect: "submitted"})
			}
			if cur.Display != "on" {
				return fail(&wire.Failure{Code: wire.WakeRequired, Effect: "submitted"})
			}
		}
		if err := s.withInput(ctx, func(c xpcChannel) error {
			return keyboardChord(ctx, c, keys, check)
		}); err != nil {
			return fail(err)
		}
		result.Effect = "submitted"
	}
	if unlockedEarly {
		if err := wait(ctx, unlockFinalSettle); err != nil {
			return fail(submittedError(err))
		}
		_, _ = readState()
		result.CompletedSteps = 1
		return result, nil
	}

	// Step 5: wait for Lockdown PasswordProtected to transition to unlocked.
	pollUnlock := func(attempts int) (DeviceState, bool, error) {
		var latest DeviceState
		for i := 0; i < attempts; i++ {
			if err := wait(ctx, unlockPollInterval); err != nil {
				return latest, false, submittedError(err)
			}
			if err := check(); err != nil {
				return latest, false, submittedError(err)
			}
			var stateErr error
			latest, stateErr = readState()
			if stateErr != nil {
				return latest, false, submittedError(stateErr)
			}
			if latest.Lock == "unlocked" {
				return latest, true, nil
			}
		}
		return latest, false, nil
	}

	after, unlocked, err := pollUnlock(unlockPollAttempts)
	if err != nil {
		return fail(err)
	}
	if !unlocked && after.Lock == "locked" && after.Display == "on" && !isAutoSubmitNumericPasscode(passcode) {
		if err := s.withInput(ctx, func(c xpcChannel) error {
			return keyboardChord(ctx, c, []uint64{0x28}, check)
		}); err != nil {
			return fail(err)
		}
		after, unlocked, err = pollUnlock(unlockReturnPolls)
		if err != nil {
			return fail(err)
		}
	}
	if !unlocked {
		if after.Lock == "locked" {
			return nil, &wire.Failure{Code: wire.PasscodeRejected, Effect: "submitted", CompletedSteps: 0}
		}
		return nil, &wire.Failure{Code: wire.OutcomeUnknown, Effect: "submitted", CompletedSteps: 0}
	}
	if err := wait(ctx, unlockFinalSettle); err != nil {
		return fail(submittedError(err))
	}
	_, _ = readState()
	result.CompletedSteps = 1
	return result, nil
}
