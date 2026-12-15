// A single JSON request on stdin, one response on stdout. Closing stdin cancels the
// ceremony. Window handles are decimal strings so JavaScript never rounds a pointer.
package main

import (
	"bytes"
	"encoding/json"
	"strings"
	"time"
	"unsafe"
)

type request struct {
	Op                                        string
	HWND                                      uintptr `json:"hwnd,string"`
	Deadline                                  int64
	RPID, RPName                              string
	ClientDataJSON                            []byte
	UserID                                    []byte
	UserName, DisplayName                     string
	Algorithms                                []int32
	Attachment, ResidentKey, UserVerification string
	Credentials                               []struct {
		ID         []byte
		Transports uint32
	}
}

type response struct {
	Kind              string `json:"kind"`
	CredentialID      []byte `json:"credentialId,omitempty"`
	Attestation       []byte `json:"attestationObject,omitempty"`
	AuthenticatorData []byte `json:"authenticatorData,omitempty"`
	Signature         []byte `json:"signature,omitempty"`
	UserID            []byte `json:"userHandle,omitempty"`
	Transport         uint32 `json:"transport,omitempty"`
	Resident          *bool  `json:"resident,omitempty"`
	Error             string `json:"error,omitempty"`
}

var refused = response{Kind: "refused", Error: "NotAllowedError"}

func parseRequest(line []byte, now time.Time) (request, bool) {
	var r request
	if json.Unmarshal(line, &r) != nil || r.HWND == 0 || r.Deadline <= now.UnixMilli() ||
		r.Deadline > now.Add(10*time.Minute).UnixMilli() || len(r.RPID) == 0 || len(r.RPID) > 253 ||
		len(r.ClientDataJSON) > 16384 || !json.Valid(r.ClientDataJSON) || len(r.Credentials) > 64 ||
		verification[r.UserVerification] == 0 {
		return request{}, false
	}
	for _, s := range []string{r.RPID, r.RPName, r.UserName, r.DisplayName} {
		if strings.IndexByte(s, 0) >= 0 || len(s) > 4096 {
			return request{}, false
		}
	}
	for _, c := range r.Credentials {
		if len(c.ID) == 0 || len(c.ID) > 1023 {
			return request{}, false
		}
	}
	switch r.Op {
	case "create":
		if len(r.Algorithms) == 0 || len(r.Algorithms) > 64 || len(r.UserID) == 0 || len(r.UserID) > 64 ||
			verification[r.ResidentKey] == 0 {
			return request{}, false
		}
		if _, ok := attachments[r.Attachment]; !ok {
			return request{}, false
		}
	case "get":
	default:
		return request{}, false
	}
	return r, true
}

// The result belongs to webauthn.dll until its matching WebAuthNFree* call.
func copyBytes(p *byte, n, max uint32) []byte {
	if p == nil || n == 0 || n > max {
		return nil
	}
	return bytes.Clone(unsafe.Slice(p, n))
}
