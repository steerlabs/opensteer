package main

import (
	"bufio"
	"encoding/json"
	"os"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
)

var (
	dll            = windows.NewLazySystemDLL("webauthn.dll")
	version        = dll.NewProc("WebAuthNGetApiVersionNumber")
	makeCredential = dll.NewProc("WebAuthNAuthenticatorMakeCredential")
	getAssertion   = dll.NewProc("WebAuthNAuthenticatorGetAssertion")
	freeCredential = dll.NewProc("WebAuthNFreeCredentialAttestation")
	freeAssertion  = dll.NewProc("WebAuthNFreeAssertion")
	cancellationID = dll.NewProc("WebAuthNGetCancellationId")
	cancel         = dll.NewProc("WebAuthNCancelCurrentOperation")
)

func apiVersion() uint32 {
	for _, proc := range []*windows.LazyProc{version, makeCredential, getAssertion, freeCredential, freeAssertion, cancellationID, cancel} {
		if proc.Find() != nil {
			return 0
		}
	}
	api, _, _ := version.Call()
	return uint32(api)
}

func main() {
	api := apiVersion()
	if len(os.Args) == 2 && os.Args[1] == "--probe" {
		if api == 0 {
			os.Exit(1)
		}
		return
	}
	input := bufio.NewScanner(os.Stdin)
	input.Buffer(nil, 256*1024)
	if api == 0 || !input.Scan() {
		os.Exit(1)
	}
	r, ok := parseRequest(input.Bytes(), time.Now())
	if !ok {
		os.Exit(1)
	}
	var id guid
	hr, _, _ := cancellationID.Call(uintptr(unsafe.Pointer(&id)))
	if hr != 0 {
		os.Exit(1)
	}
	// EOF (including Electron exiting) cancels even while the UI call blocks.
	// Retry if EOF beat registration of the operation by a few milliseconds.
	go func() {
		input.Scan()
		for {
			hr, _, _ := cancel.Call(uintptr(unsafe.Pointer(&id)))
			if hr == 0 {
				return
			}
			time.Sleep(25 * time.Millisecond)
		}
	}()
	if json.NewEncoder(os.Stdout).Encode(r.perform(api, &id)) != nil {
		os.Exit(1)
	}
}

// parseRequest has rejected embedded NULs.
func wide(s string) *uint16 {
	p, _ := windows.UTF16PtrFromString(s)
	return p
}

func (r *request) perform(api uint32, id *guid) response {
	remaining := r.Deadline - time.Now().UnixMilli()
	if remaining <= 0 {
		return refused
	}
	publicKey := wide("public-key")
	data := clientData{1, uint32(len(r.ClientDataJSON)), &r.ClientDataJSON[0], wide("SHA-256")}
	if r.Op == "create" {
		rp := rpEntity{Version: 1, ID: wide(r.RPID), Name: wide(r.RPName)}
		user := userEntity{Version: 1, IDSize: uint32(len(r.UserID)), ID: &r.UserID[0], Name: wide(r.UserName), DisplayName: wide(r.DisplayName)}
		params := make([]parameter, len(r.Algorithms))
		for i, alg := range r.Algorithms {
			params[i] = parameter{1, publicKey, alg}
		}
		algorithms := items(params)
		options := r.creationOptions(api, uint32(remaining), id, publicKey)
		var result *attestation
		hr, _, _ := makeCredential.Call(r.HWND, uintptr(unsafe.Pointer(&rp)), uintptr(unsafe.Pointer(&user)),
			uintptr(unsafe.Pointer(&algorithms)), uintptr(unsafe.Pointer(&data)), uintptr(unsafe.Pointer(&options)), uintptr(unsafe.Pointer(&result)))
		if result != nil {
			defer freeCredential.Call(uintptr(unsafe.Pointer(result)))
		}
		if uint32(hr) == uint32(windows.NTE_EXISTS) {
			return response{Kind: "refused", Error: "InvalidStateError"}
		}
		if uint32(hr) == uint32(windows.NTE_NOT_SUPPORTED) {
			return response{Kind: "refused", Error: "NotSupportedError"}
		}
		if hr != 0 || result == nil {
			return refused
		}
		out := response{Kind: "created", CredentialID: copyBytes(result.ID, result.IDSize, 1023),
			Attestation: copyBytes(result.Object, result.ObjectSize, 1<<20)}
		if result.Version >= 3 {
			out.Transport = result.Transport
		}
		if result.Version >= 4 {
			resident := result.Resident != 0
			out.Resident = &resident
		}
		return out
	}
	options := getOptions{Version: 4, Timeout: uint32(remaining), Verification: verification[r.UserVerification],
		Cancel: id, Allow: r.credentialList(publicKey, api)}
	var result *assertion
	hr, _, _ := getAssertion.Call(r.HWND, uintptr(unsafe.Pointer(wide(r.RPID))), uintptr(unsafe.Pointer(&data)),
		uintptr(unsafe.Pointer(&options)), uintptr(unsafe.Pointer(&result)))
	if result != nil {
		defer freeAssertion.Call(uintptr(unsafe.Pointer(result)))
	}
	if hr != 0 || result == nil || result.UserIDSize > 64 {
		return refused
	}
	out := response{Kind: "asserted", CredentialID: copyBytes(result.Credential.ID, result.Credential.Size, 1023),
		AuthenticatorData: copyBytes(result.AuthData, result.AuthDataSize, 1<<20),
		Signature:         copyBytes(result.Signature, result.SignatureSize, 16384), UserID: copyBytes(result.UserID, result.UserIDSize, 64)}
	if result.Version >= 4 {
		out.Transport = result.Transport
	}
	return out
}
