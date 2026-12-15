package main

// Win32 layouts from microsoft/webauthn's webauthn.h. Fields follow the SDK order.
// Only the versioned prefixes we use are declared. BOOL, DWORD and LONG are 32-bit.
var verification = map[string]uint32{"required": 1, "preferred": 2, "discouraged": 3}
var attachments = map[string]uint32{"": 0, "platform": 1, "cross-platform": 2}

type guid [16]byte
type list[T any] struct {
	Count uint32
	First *T
}

func items[T any](slice []T) list[T] {
	if len(slice) == 0 {
		return list[T]{}
	}
	return list[T]{uint32(len(slice)), &slice[0]}
}

type rpEntity struct {
	Version        uint32
	ID, Name, Icon *uint16
}
type userEntity struct {
	Version, IDSize         uint32
	ID                      *byte
	Name, Icon, DisplayName *uint16
}
type clientData struct {
	Version, Size uint32
	Data          *byte
	Hash          *uint16
}
type parameter struct {
	Version   uint32
	Type      *uint16
	Algorithm int32
}
type credential struct {
	Version, Size uint32
	ID            *byte
	Type          *uint16
}
type credentialEx struct {
	credential
	Transports uint32
}
type makeOptions struct {
	Version, Timeout                                              uint32
	Credentials                                                   list[credential]
	Extensions                                                    list[byte]
	Attachment, RequireResident, Verification, Attestation, Flags uint32
	Cancel                                                        *guid
	Exclude                                                       *list[*credentialEx]
	EnterpriseAttestation, LargeBlob, PreferResident              uint32
}
type getOptions struct {
	Version, Timeout                uint32
	Credentials                     list[credential]
	Extensions                      list[byte]
	Attachment, Verification, Flags uint32
	AppID                           *uint16
	UsedAppID                       *int32
	Cancel                          *guid
	Allow                           *list[*credentialEx]
}
type attestation struct {
	Version                                                        uint32
	Format                                                         *uint16
	AuthDataSize                                                   uint32
	AuthData                                                       *byte
	AttestationSize                                                uint32
	Attestation                                                    *byte
	DecodeType                                                     uint32
	Decoded                                                        *byte
	ObjectSize                                                     uint32
	Object                                                         *byte
	IDSize                                                         uint32
	ID                                                             *byte
	Extensions                                                     list[byte]
	Transport, EnterpriseAttestation, LargeBlobSupported, Resident uint32
}
type assertion struct {
	Version, AuthDataSize uint32
	AuthData              *byte
	SignatureSize         uint32
	Signature             *byte
	Credential            credential
	UserIDSize            uint32
	UserID                *byte
	Extensions            list[byte]
	BlobSize              uint32
	Blob                  *byte
	BlobStatus            uint32
	HMACSecret            *byte
	Transport             uint32
}

func (r *request) credentialList(publicKey *uint16, api uint32) *list[*credentialEx] {
	if len(r.Credentials) == 0 {
		return nil
	}
	entries := make([]*credentialEx, len(r.Credentials))
	for i, c := range r.Credentials {
		mask := c.Transports
		if api < 6 {
			mask &= 0x17
		} // USB, NFC, BLE and internal
		entries[i] = &credentialEx{credential{1, uint32(len(c.ID)), &c.ID[0], publicKey}, mask}
	}
	result := items(entries)
	return &result
}

func (r *request) creationOptions(api, timeout uint32, id *guid, publicKey *uint16) makeOptions {
	options := makeOptions{Version: 3, Timeout: timeout, Attachment: attachments[r.Attachment],
		Verification: verification[r.UserVerification], Attestation: 1, // none
		Cancel: id, Exclude: r.credentialList(publicKey, api)}
	if r.ResidentKey == "required" {
		options.RequireResident = 1
	}
	if api >= 3 {
		options.Version = 4
		if r.ResidentKey == "preferred" {
			options.PreferResident = 1
		}
	}
	return options
}
