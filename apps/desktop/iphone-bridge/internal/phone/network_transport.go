package phone

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net"
	"os"
	"syscall"
	"time"

	"github.com/danielpaulus/go-ios/ios"
	"github.com/danielpaulus/go-ios/ios/tunnel"
	"github.com/google/uuid"
	"github.com/steerlabs/opensteer/iphone-bridge/internal/wire"
)

type wirelessState struct {
	Enabled  bool
	Previous bool
	Changed  bool
	Pair     *tunnel.RemotePairRecord
}
type wirelessSettings interface {
	WifiSetting(context.Context, ios.DeviceEntry) (bool, error)
	SetWifiSetting(context.Context, ios.DeviceEntry, bool) error
}

const wirelessDomain = "com.apple.mobile.wireless_lockdown"

func wirelessLockdown(ctx context.Context, d ios.DeviceEntry) (*ios.LockDownConnection, error) {
	d.Context = ctx
	c, err := ios.ConnectLockdownWithSession(d)
	if err != nil {
		return nil, networkFailure(err)
	}
	id, err := c.GetValue("UniqueDeviceID")
	if err != nil || id != d.Properties.SerialNumber {
		c.Close()
		return nil, wire.Fail(wire.WifiIdentityMismatch)
	}
	return c, nil
}
func (SystemUSB) WifiSetting(ctx context.Context, d ios.DeviceEntry) (bool, error) {
	c, err := wirelessLockdown(ctx, d)
	if err != nil {
		return false, err
	}
	defer c.Close()
	value, err := c.GetValueForDomain("EnableWifiDebugging", wirelessDomain)
	if err != nil {
		return false, networkFailure(err)
	}
	enabled, ok := value.(bool)
	if !ok {
		return false, wire.Fail(wire.WifiTransportUnsupported)
	}
	return enabled, nil
}
func (SystemUSB) SetWifiSetting(ctx context.Context, d ios.DeviceEntry, enabled bool) error {
	c, err := wirelessLockdown(ctx, d)
	if err != nil {
		return err
	}
	defer c.Close()
	return networkError(c.SetValueForDomain("EnableWifiDebugging", wirelessDomain, enabled))
}
func networkError(err error) error {
	if err == nil {
		return nil
	}
	return networkFailure(err)
}
func networkFailure(err error) *wire.Failure {
	if errors.Is(err, syscall.EPERM) || errors.Is(err, syscall.EACCES) {
		return wire.Fail(wire.LocalNetworkPermissionRequired)
	}
	if errors.Is(err, tunnel.ErrRemotePeerProof) || errors.Is(err, ios.ErrRSDIdentityMismatch) {
		return wire.Fail(wire.WifiIdentityMismatch)
	}
	if errors.Is(err, tunnel.ErrRemotePairingRequired) {
		return wire.Fail(wire.WifiPairingRequired)
	}
	if errors.Is(err, tunnel.ErrRemotePairingDenied) {
		return wire.Fail(wire.WifiPairingDenied)
	}
	if errors.Is(err, tunnel.ErrRemotePairingBusy) || errors.Is(err, tunnel.ErrRemotePairingUnavailable) || errors.Is(err, tunnel.ErrRemotePairingProtocol) {
		return wire.Fail(wire.WifiPairingFailed)
	}
	// An unrecognised network error is a failed attempt, never proof the phone can't use Wi-Fi.
	f := Classify(err, wire.TunnelFailed)
	switch f.Code {
	case wire.IdentityMismatch:
		return wire.Fail(wire.WifiIdentityMismatch)
	case wire.TrustRequired, wire.PairingRevoked:
		return wire.Fail(wire.WifiPairingRequired)
	}
	return f
}

// pairingFailure keeps the reasons a person can act on and reports every other failed
// Pair Setup as retryable: the USB link that carried it was working a moment ago.
func pairingFailure(err error) *wire.Failure {
	f := networkFailure(err)
	switch f.Code {
	case wire.TunnelFailed, wire.ProtocolUnsupported, wire.NativeServiceFailed, wire.WifiTransportUnsupported:
		return wire.Fail(wire.WifiPairingFailed)
	}
	return f
}

// Withdrawal is durable even when the phone has no current transport.
func (m *Manager) withdrawWifi(ctx context.Context, params *wire.ForgetBindingParams) error {
	identity := params.UDID
	owner := Owner{params.DeploymentID, params.HostInstanceID, params.RunnerID, params.DeviceID, params.DriverGeneration}
	m.mu.Lock()
	var phone *localPhone
	for _, p := range m.phones {
		if p.identity == identity {
			phone = p
			break
		}
	}
	if phone != nil && phone.reservation != nil && phone.reservation.owner != owner {
		m.mu.Unlock()
		return wire.Fail(wire.OwnedElsewhere)
	}
	if phone == nil || phone.reservation == nil {
		reservation, err := Reserve(m.root, identity, owner)
		if err != nil {
			m.mu.Unlock()
			return err
		}
		if phone != nil {
			phone.reservation = reservation
		}
		defer func() {
			m.mu.Lock()
			if phone != nil && phone.reservation == reservation {
				phone.reservation = nil
			}
			_ = reservation.Close()
			m.mu.Unlock()
		}()
	}
	state := m.wifi[identity]
	state.Enabled = false
	state.Pair = nil
	if params.KeepPhoneWifiSetting {
		state.Changed = false
	}
	m.wifi[identity] = state
	err := m.saveWifi()
	m.mu.Unlock()
	if phone != nil {
		m.invalidateNetwork(phone)
	}
	if err != nil {
		return err
	}
	if err := m.reconcile(); err != nil {
		return err
	}
	if params.KeepPhoneWifiSetting {
		return nil
	}
	m.mu.Lock()
	if phone == nil || phone.entry.DeviceID == 0 {
		m.mu.Unlock()
		return nil
	}
	ref := wire.PhoneRef{LocalPhoneID: phone.id, NativeEpoch: phone.epoch}
	m.mu.Unlock()
	_, err = m.withPhone(ctx, ref, func(ctx context.Context, p *localPhone) (interface{}, error) {
		return m.wifiSetup(ctx, p, "setup.disableWifi")
	})
	return err
}
func (m *Manager) wifiSetup(ctx context.Context, p *localPhone, method string) (interface{}, error) {
	unlock, err := m.setupLock(p)
	if err != nil {
		return nil, err
	}
	defer unlock()
	settings, ok := m.usb.(wirelessSettings)
	if !ok {
		return nil, wire.Fail(wire.WifiTransportUnsupported)
	}
	d := m.device(p)
	m.mu.Lock()
	state := m.wifi[p.identity]
	active := p.sessionID != ""
	m.mu.Unlock()
	if active && method != "setup.disableWifi" {
		return nil, wire.Fail(wire.PhoneInUse)
	}
	switch method {
	case "setup.enableWifi":
		if d.Properties.ConnectionType != "USB" {
			return nil, wire.Fail(wire.WifiPairingRequired)
		}
		if _, err := m.usb.Inspect(ctx, d); err != nil {
			return nil, err
		}
		previous, err := settings.WifiSetting(ctx, d)
		if err != nil {
			return nil, err
		}
		if _, err := m.ensureTransport(ctx, p); err != nil {
			return nil, err
		}
		if !state.Changed {
			state.Previous = previous
			state.Changed = !previous
		}
		state.Enabled = true
		// Persist intent before changing the phone so a canceled setup can restore it later.
		m.mu.Lock()
		m.wifi[p.identity] = state
		err = m.saveWifi()
		m.mu.Unlock()
		if err != nil {
			return nil, err
		}
		if !previous {
			if err := settings.SetWifiSetting(ctx, d, true); err != nil {
				return nil, err
			}
		}
	case "setup.disableWifi":
		m.mu.Lock()
		state.Enabled = false
		m.wifi[p.identity] = state
		err = m.saveWifi()
		m.mu.Unlock()
		// Withdraw admissions even when saving the preference failed.
		m.invalidateNetwork(p)
		defer func() { _ = m.reconcile() }()
		if err != nil {
			return nil, err
		}
		if state.Changed {
			if d.DeviceID < 1 {
				return nil, wire.Fail(wire.WifiPhoneNotFound)
			}
			if err := settings.SetWifiSetting(ctx, d, state.Previous); err != nil {
				return nil, err
			}
			state.Changed = false
		}
	case "setup.pairWifi":
		if !state.Enabled {
			return nil, wire.Fail(wire.WifiNotEnabled)
		}
		if d.Properties.ConnectionType != "USB" {
			return nil, wire.Fail(wire.WifiPairingRequired)
		}
		s, err := m.ensureTransport(ctx, p)
		if err != nil {
			return nil, err
		}
		x, err := s.OpenXPC(ctx, "com.apple.internal.dt.coredevice.untrusted.tunnelservice")
		if err != nil {
			return nil, pairingFailure(err)
		}
		consent := func(stage tunnel.PairStage) { slog.Debug("bridge.wifi-pairing", "stage", string(stage)) }
		record, err := tunnel.PairRemote(ctx, x, p.identity, uuid.New().String(), localPairHost(ctx), consent)
		if err != nil {
			return nil, pairingFailure(err)
		}
		state.Pair = record
	}
	m.mu.Lock()
	m.wifi[p.identity] = state
	err = m.saveWifi()
	m.mu.Unlock()
	if err == nil {
		err = m.reconcile()
	}
	return wire.Empty{}, err
}
func (m *Manager) invalidateNetwork(p *localPhone) {
	m.mu.Lock()
	var s *Session
	if p.entry.Properties.ConnectionType == "Network" {
		m.bumpEpochLocked(p)
		if p.cancel != nil {
			p.cancel()
		}
		s = p.session
		p.session = nil
		p.sessionID = ""
		m.revision++
	}
	m.mu.Unlock()
	if s != nil {
		_ = s.Close()
	}
	if m.publish != nil {
		m.publish(m.roster())
	}
}

const systemNetworkProbeTimeout = 5 * time.Second

// isAuthoritativeNetworkRefusal reports failures from a usbmuxd Network probe that
// reflect a real security, policy, or setup refusal and must not downgrade to direct Wi-Fi.
// Every transport/usbmuxd failure falls through to direct Remote Pairing.
func isAuthoritativeNetworkRefusal(code wire.Reason, hasPair bool) bool {
	switch code {
	case wire.WifiIdentityMismatch,
		wire.IdentityMismatch,
		wire.DeveloperModeRequired,
		wire.DeveloperModeUnknown,
		wire.Unsupported,
		wire.UnsupportedIOS,
		wire.TrustPending,
		wire.TrustDenied,
		wire.LocalNetworkPermissionRequired,
		wire.Cancelled:
		return true
	case wire.PhoneLocked:
		return !hasPair
	default:
		return false
	}
}

func (m *Manager) openTransport(lifetime, ctx context.Context, p *localPhone) (*Session, error) {
	// Setup and ordinary sessions must select the same capture backend.
	s, err := m.dialTransport(lifetime, ctx, p)
	if err == nil {
		m.mu.Lock()
		s.mediaFactory, s.visionOCR = m.mediaFactory, m.visionOCR
		m.mu.Unlock()
	}
	return s, err
}

func (m *Manager) dialTransport(lifetime, ctx context.Context, p *localPhone) (*Session, error) {
	d := m.device(p)
	if d.Properties.ConnectionType == "USB" {
		return m.usb.Open(lifetime, ctx, d)
	}
	m.mu.Lock()
	state := m.wifi[p.identity]
	m.mu.Unlock()
	if !state.Enabled {
		return nil, wire.Fail(wire.WifiNotEnabled)
	}
	hasPair := state.Pair.Valid()
	if d.DeviceID > 0 {
		probeCtx := ctx
		var cancelProbe context.CancelFunc
		if hasPair {
			probeCtx, cancelProbe = context.WithTimeout(ctx, systemNetworkProbeTimeout)
		}
		s, err := m.usb.Open(lifetime, probeCtx, d)
		if cancelProbe != nil {
			cancelProbe()
		}
		if err == nil {
			return s, nil
		}
		if hasPair && ctx.Err() == nil && probeCtx.Err() != nil {
			slog.Debug("bridge.wifi-transport", "stage", "usbmux-fallback", "reason", string(wire.DeadlineExceeded))
		} else {
			reason := networkFailure(err)
			if isAuthoritativeNetworkRefusal(reason.Code, hasPair) {
				return nil, reason
			}
			slog.Debug("bridge.wifi-transport", "stage", "usbmux-fallback", "reason", string(reason.Code))
		}
	}
	if !hasPair {
		return nil, wire.Fail(wire.WifiPairingRequired)
	}
	candidates, err := m.browseFor(ctx, state.Pair.PeerIRK)
	if err != nil {
		reason := networkFailure(err)
		slog.Debug("bridge.wifi-transport", "stage", "browse", "reason", string(reason.Code))
		return nil, reason
	}
	selected, err := selectRemoteCandidate(candidates, state.Pair.PeerIRK, time.Now())
	if err != nil {
		slog.Debug("bridge.wifi-transport", "stage", "select", "reason", string(Classify(err, wire.WifiPhoneNotFound).Code))
		return nil, err
	}
	dial := func(ctx context.Context, port uint16) (net.Conn, error) {
		if !selected.validEndpoint(time.Now()) {
			return nil, wire.Fail(wire.WifiPhoneNotFound)
		}
		// Reconcile the local interface before each dial; a cached address cannot escape onto a VPN.
		interfaces, err := m.interfaces()
		if err != nil {
			return nil, networkFailure(err)
		}
		valid := false
		for _, i := range interfaces {
			if i.Index == selected.Interface.Index && i.Name == selected.Interface.Name {
				copy := selected
				copy.Interface = i
				valid = copy.validEndpoint(time.Now())
			}
		}
		if !valid {
			return nil, wire.Fail(wire.WifiPhoneNotFound)
		}
		return m.dial(ctx, selected, port)
	}
	control, err := dial(ctx, selected.Port)
	if err != nil {
		reason := networkFailure(err)
		slog.Debug("bridge.wifi-transport", "stage", "dial", "reason", string(reason.Code))
		return nil, reason
	}
	t, err := tunnel.OpenRemoteUserspace(lifetime, ctx, control, state.Pair, dial)
	if err != nil {
		reason := networkFailure(err)
		slog.Debug("bridge.wifi-transport", "stage", "remote-tunnel", "reason", string(reason.Code))
		return nil, reason
	}
	s, err := sessionFromTunnel(ctx, t, p.identity)
	if err != nil {
		reason := networkFailure(err)
		slog.Debug("bridge.wifi-transport", "stage", "rsd", "reason", string(reason.Code))
		return nil, reason
	}
	s.directWifi = true
	slog.Debug("bridge.wifi-transport", "stage", "ready", "reason", "")
	return s, nil
}
func (m *Manager) loadWifi() error {
	m.wifi = map[string]wirelessState{}
	f, err := m.root.OpenFile("wifi.v1.json", os.O_RDONLY|syscall.O_NOFOLLOW, 0)
	if os.IsNotExist(err) {
		return nil
	}
	if err != nil {
		return wire.Fail(wire.NotInitialized)
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil || !privateFile(info) {
		return wire.Fail(wire.NotInitialized)
	}
	data, err := io.ReadAll(io.LimitReader(f, 131073))
	if err != nil || len(data) > 131072 || wire.StrictDecode(data, &m.wifi) != nil || len(m.wifi) > 64 {
		return wire.Fail(wire.NotInitialized)
	}
	for id, state := range m.wifi {
		if len(id) == 0 || len(id) > 128 || (state.Pair != nil && (!state.Pair.Valid() || state.Pair.UDID != id)) {
			return wire.Fail(wire.NotInitialized)
		}
	}
	return nil
}
func (m *Manager) saveWifi() error {
	data, err := json.Marshal(m.wifi)
	if err != nil || len(data) > 131072 {
		return wire.Fail(wire.NativeServiceFailed)
	}
	f, err := m.root.OpenFile("wifi.v1.tmp", os.O_WRONLY|os.O_CREATE|syscall.O_NOFOLLOW, 0600)
	if err != nil {
		return wire.Fail(wire.NativeServiceFailed)
	}
	info, e := f.Stat()
	if e != nil || !privateFile(info) {
		f.Close()
		return wire.Fail(wire.NativeServiceFailed)
	}
	err = f.Truncate(0)
	if err == nil {
		_, err = f.Write(data)
	}
	if err == nil {
		err = f.Sync()
	}
	err = errors.Join(err, f.Close())
	if err == nil {
		err = m.root.Rename("wifi.v1.tmp", "wifi.v1.json")
	}
	if err == nil {
		directory, e := m.root.Open(".")
		if e != nil {
			err = e
		} else {
			err = errors.Join(directory.Sync(), directory.Close())
		}
	}
	return ClassifyOrNil(err, wire.NativeServiceFailed)
}

func (m *Manager) preemptWifi(ref wire.PhoneRef) (wire.PhoneRef, error) {
	m.mu.Lock()
	p := m.phones[ref.LocalPhoneID]
	if p == nil || p.epoch != ref.NativeEpoch {
		m.mu.Unlock()
		return ref, wire.Fail(wire.StaleEpoch)
	}
	var session *Session
	if p.entry.Properties.ConnectionType == "Network" {
		m.bumpEpochLocked(p)
		ref.NativeEpoch = p.epoch
		if p.cancel != nil {
			p.cancel()
		}
		session = p.session
		p.session = nil
		p.sessionID = ""
		m.revision++
	}
	m.mu.Unlock()
	if session != nil {
		_ = session.Close()
	}
	return ref, nil
}

// browseFor looks for one paired phone on the local network. Only tests set m.browse.
func (m *Manager) browseFor(ctx context.Context, irk []byte) ([]NetworkCandidate, error) {
	if m.browse != nil {
		return m.browse(ctx)
	}
	return browseRemoteFor(ctx, irk)
}

func (m *Manager) probeWifi(ctx context.Context, candidateID string) (wire.WifiProbeResult, error) {
	m.mu.Lock()
	p := m.phones[candidateID]
	if p == nil || p.entry.DeviceID == 0 {
		m.mu.Unlock()
		return wire.WifiProbeResult{Reachable: false}, nil
	}
	if p.entry.DeviceID > 0 {
		transport := "wifi"
		if p.entry.Properties.ConnectionType == "USB" {
			transport = "usb"
		}
		m.mu.Unlock()
		return wire.WifiProbeResult{Reachable: true, Transport: &transport}, nil
	}
	state := m.wifi[p.identity]
	m.mu.Unlock()
	if !state.Enabled || !state.Pair.Valid() {
		return wire.WifiProbeResult{Reachable: false}, nil
	}
	candidates, err := m.browseFor(ctx, state.Pair.PeerIRK)
	if err != nil {
		if errors.Is(err, context.Canceled) || errors.Is(err, context.DeadlineExceeded) {
			return wire.WifiProbeResult{}, Classify(err, wire.DeadlineExceeded)
		}
		if failure := networkFailure(err); failure.Code == wire.LocalNetworkPermissionRequired {
			return wire.WifiProbeResult{}, failure
		}
		return wire.WifiProbeResult{Reachable: false}, nil
	}
	if _, err := selectRemoteCandidate(candidates, state.Pair.PeerIRK, time.Now()); err != nil {
		return wire.WifiProbeResult{Reachable: false}, nil
	}
	transport := "wifi"
	return wire.WifiProbeResult{Reachable: true, Transport: &transport}, nil
}

func (m *Manager) restoreWifi(ref wire.PhoneRef) {
	defer m.wg.Done()
	defer func() { m.mu.Lock(); delete(m.restoring, ref.LocalPhoneID); m.mu.Unlock() }()
	ctx, cancel := context.WithTimeout(m.ctx, 5*time.Second)
	defer cancel()
	_, _ = m.withPhone(ctx, ref, func(ctx context.Context, p *localPhone) (interface{}, error) {
		return m.wifiSetup(ctx, p, "setup.disableWifi")
	})
}
