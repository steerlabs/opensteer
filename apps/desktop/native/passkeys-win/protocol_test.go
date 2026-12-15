package main

import (
	"bytes"
	"strings"
	"testing"
	"time"
	"unsafe"
)

const creation = `{"op":"create","hwnd":"9007199254740993","rpId":"example.com","rpName":"Example",
"deadline":123456,"clientDataJSON":"e30=","userId":"AQ==","userName":"user","displayName":"User",
"algorithms":[-7,-257],"credentials":[{"id":"Ag==","transports":33}],
"attachment":"platform","residentKey":"preferred","userVerification":"required"}`

func TestRequest(t *testing.T) {
	now := time.UnixMilli(123000)
	r, ok := parseRequest([]byte(creation), now)
	if !ok || uint64(r.HWND) != 9007199254740993 || r.RPID != "example.com" || !bytes.Equal(r.UserID, []byte{1}) || string(r.ClientDataJSON) != "{}" {
		t.Fatal("lost request data")
	}
	var id guid
	options := r.creationOptions(6, 456, &id, nil)
	if options.Version != 4 || options.Cancel != &id || options.Attestation != 1 || options.Attachment != 1 ||
		options.PreferResident != 1 || options.RequireResident != 0 || options.Verification != 1 ||
		options.Timeout != 456 || options.Exclude.Count != 1 || (*options.Exclude.First).Transports != 33 ||
		*(*options.Exclude.First).ID != 2 {
		t.Fatalf("bad options: %+v", options)
	}
	r.ResidentKey = "required"
	legacy := r.creationOptions(1, 456, &id, nil)
	if legacy.Version != 3 || legacy.PreferResident != 0 || legacy.RequireResident != 1 || (*legacy.Exclude.First).Transports != 1 {
		t.Fatal("bad legacy options")
	}
	get, ok := parseRequest([]byte(`{"op":"get","hwnd":"32","deadline":123456,"clientDataJSON":"e30=","rpId":"example.com","userVerification":"preferred"}`), now)
	if !ok || get.credentialList(nil, 1) != nil {
		t.Fatal("discoverable request rejected")
	}
}

func TestRejectInvalidRequests(t *testing.T) {
	for _, replacement := range [][2]string{
		{"9007199254740993", "0"}, {"123456", "121000"}, {"123456", "999999999"},
		{"example.com", `ex\u0000ample.com`}, {"create", "read"}, {"required", "invalid"},
		{"Ag==", ""}, {"AQ==", ""}, {"e30=", "AA=="}, {"[-7,-257]", "[]"},
	} {
		if _, ok := parseRequest([]byte(strings.Replace(creation, replacement[0], replacement[1], 1)), time.UnixMilli(123000)); ok {
			t.Errorf("accepted %v", replacement)
		}
	}
}

func TestCopyBeforeFree(t *testing.T) {
	data := []byte{1, 2}
	copied := copyBytes(&data[0], 2, 2)
	data[0] = 0
	if copied[0] != 1 || copyBytes(&data[0], 3, 2) != nil || copyBytes(nil, 1, 2) != nil {
		t.Fatal("invalid native result copy")
	}
}

func TestWin64Layout(t *testing.T) {
	// Check the versioned field boundaries and padding on both supported 64-bit architectures.
	if unsafe.Sizeof(credential{}) != 24 || unsafe.Sizeof(credentialEx{}) != 32 ||
		unsafe.Sizeof(userEntity{}) != 40 || unsafe.Sizeof(parameter{}) != 24 ||
		unsafe.Offsetof(makeOptions{}.Cancel) != 64 || unsafe.Offsetof(makeOptions{}.PreferResident) != 88 ||
		unsafe.Offsetof(getOptions{}.Cancel) != 72 || unsafe.Offsetof(getOptions{}.Allow) != 80 ||
		unsafe.Offsetof(attestation{}.Object) != 72 || unsafe.Offsetof(attestation{}.ID) != 88 ||
		unsafe.Offsetof(attestation{}.Transport) != 112 || unsafe.Offsetof(attestation{}.Resident) != 124 ||
		unsafe.Offsetof(assertion{}.Credential) != 32 || unsafe.Offsetof(assertion{}.UserID) != 64 ||
		unsafe.Offsetof(assertion{}.Transport) != 120 {
		t.Fatal("Win64 WebAuthn layout changed")
	}
}
