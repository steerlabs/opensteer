package main

import (
	"errors"
	"fmt"
	"net"
	"os"
	"path/filepath"
	"strings"
	"unsafe"

	"github.com/Microsoft/go-winio"
	"golang.org/x/sys/windows"
)

const cmsgSignerCertInfoParam = 7

var (
	modCrypt32           = windows.NewLazySystemDLL("crypt32.dll")
	procCryptMsgGetParam = modCrypt32.NewProc("CryptMsgGetParam")
	procCryptMsgClose    = modCrypt32.NewProc("CryptMsgClose")
)

type windowsBrowserSpec struct {
	relPath    string
	publishers []string
}

var windowsBrowserSpecs = []windowsBrowserSpec{
	{relPath: `Google\Chrome\Application\chrome.exe`, publishers: []string{"Google LLC", "Google Inc"}},
	{relPath: `Google\Chrome Beta\Application\chrome.exe`, publishers: []string{"Google LLC", "Google Inc"}},
	{relPath: `Google\Chrome SxS\Application\chrome.exe`, publishers: []string{"Google LLC", "Google Inc"}},
	{relPath: `Chromium\Application\chrome.exe`, publishers: []string{"Google LLC", "The Chromium Authors"}},
	{relPath: `Chromium\Application\chromium.exe`, publishers: []string{"Google LLC", "The Chromium Authors"}},
	{relPath: `Microsoft\Edge\Application\msedge.exe`, publishers: []string{"Microsoft Corporation"}},
	{relPath: `BraveSoftware\Brave-Browser\Application\brave.exe`, publishers: []string{"Brave Software, Inc."}},
	{relPath: `Vivaldi\Application\vivaldi.exe`, publishers: []string{"Vivaldi Technologies AS"}},
}

func dialDesktop(path string) (net.Conn, error) {
	name, ok := strings.CutPrefix(path, `\\.\pipe\`)
	if !ok || name == "" || strings.ContainsAny(name, `\/:`) {
		return nil, errors.New("invalid local Desktop pipe name")
	}
	timeout := dialTimeout
	return winio.DialPipe(path, &timeout)
}

// Node duplicates the accepted named pipe into the verifier's standard
// input. Query the kernel for its client before Desktop reads any bytes.
func verifyPeer(expected string) error {
	return verifyPipeClient(windows.Handle(os.Stdin.Fd()), expected)
}

func verifyPipeClient(pipe windows.Handle, expected string) error {
	if !filepath.IsAbs(expected) {
		return errors.New("expected helper path must be absolute")
	}
	var pid uint32
	if err := windows.GetNamedPipeClientProcessId(pipe, &pid); err != nil {
		return err
	}
	actual, err := userProcessExecutable(pid)
	if err != nil {
		return err
	}
	resolved, err := filepath.EvalSymlinks(expected)
	if err != nil {
		return err
	}
	if !strings.EqualFold(actual, resolved) {
		return fmt.Errorf("unexpected peer executable: %s", actual)
	}
	return nil
}

func verifySocketServer(conn net.Conn) error {
	pipe, ok := conn.(interface{ Fd() uintptr })
	if !ok {
		return errors.New("desktop connection is not a named pipe")
	}
	var pid uint32
	if err := windows.GetNamedPipeServerProcessId(windows.Handle(pipe.Fd()), &pid); err != nil {
		return err
	}
	server, err := userProcessExecutable(pid)
	if err != nil {
		return err
	}
	helper, err := os.Executable()
	if err != nil {
		return err
	}
	helper, err = filepath.EvalSymlinks(helper)
	if err != nil {
		return err
	}
	return serverExecutableAllowed(helper, server)
}

func userProcessExecutable(pid uint32) (string, error) {
	process, err := windows.OpenProcess(windows.PROCESS_QUERY_LIMITED_INFORMATION|windows.SYNCHRONIZE, false, pid)
	if err != nil {
		return "", err
	}
	defer windows.CloseHandle(process)
	var token windows.Token
	if err := windows.OpenProcessToken(process, windows.TOKEN_QUERY, &token); err != nil {
		return "", err
	}
	defer token.Close()
	user, err := token.GetTokenUser()
	if err != nil {
		return "", err
	}
	self, err := windows.GetCurrentProcessToken().GetTokenUser()
	if err != nil {
		return "", err
	}
	if !self.User.Sid.Equals(user.User.Sid) {
		return "", errors.New("peer runs as another Windows user")
	}
	buffer := make([]uint16, windows.MAX_LONG_PATH)
	size := uint32(len(buffer))
	if err := windows.QueryFullProcessImageName(process, 0, &buffer[0], &size); err != nil {
		return "", err
	}
	if event, err := windows.WaitForSingleObject(process, 0); err != nil || event != uint32(windows.WAIT_TIMEOUT) {
		return "", errors.New("peer process is no longer running")
	}
	return filepath.EvalSymlinks(windows.UTF16ToString(buffer[:size]))
}

func verifyCaller() error {
	executable, err := userProcessExecutable(uint32(os.Getppid()))
	if err != nil {
		return err
	}
	return verifyCallerExecutable(executable)
}

func windowsBrowserRoots() []string {
	ids := []*windows.KNOWNFOLDERID{
		windows.FOLDERID_ProgramFiles,
		windows.FOLDERID_ProgramFilesX86,
		windows.FOLDERID_LocalAppData,
	}
	roots := make([]string, 0, len(ids))
	for _, id := range ids {
		dir, err := windows.KnownFolderPath(id, windows.KF_FLAG_DEFAULT)
		if err != nil || !filepath.IsAbs(dir) {
			continue
		}
		if resolved, err := filepath.EvalSymlinks(dir); err == nil {
			dir = resolved
		}
		roots = append(roots, dir)
	}
	return roots
}

func verifyCallerExecutable(executable string) error {
	resolvedExec, err := filepath.EvalSymlinks(executable)
	if err != nil {
		return fmt.Errorf("resolve caller path: %w", err)
	}
	for _, base := range windowsBrowserRoots() {
		for _, spec := range windowsBrowserSpecs {
			candidate := filepath.Join(base, spec.relPath)
			if resolved, err := filepath.EvalSymlinks(candidate); err == nil {
				candidate = resolved
			}
			if !strings.EqualFold(resolvedExec, candidate) {
				continue
			}
			if err := verifyAuthenticodePublisher(resolvedExec, spec.publishers); err != nil {
				return fmt.Errorf("%s failed publisher verification: %w", resolvedExec, err)
			}
			return nil
		}
	}
	return fmt.Errorf("helper was started by %s, not a supported browser", resolvedExec)
}

func verifyAuthenticodePublisher(path string, allowedPublishers []string) error {
	pathUTF16, err := windows.UTF16PtrFromString(path)
	if err != nil {
		return err
	}
	// Hold a read-only handle with FILE_SHARE_READ so the image cannot be swapped
	// between WinVerifyTrustEx and signer certificate extraction.
	handle, err := windows.CreateFile(
		pathUTF16,
		windows.GENERIC_READ,
		windows.FILE_SHARE_READ,
		nil,
		windows.OPEN_EXISTING,
		windows.FILE_ATTRIBUTE_NORMAL,
		0,
	)
	if err != nil {
		return err
	}
	defer windows.CloseHandle(handle)

	fileInfo := windows.WinTrustFileInfo{
		Size:     uint32(unsafe.Sizeof(windows.WinTrustFileInfo{})),
		FilePath: pathUTF16,
		File:     handle,
	}
	action := windows.WINTRUST_ACTION_GENERIC_VERIFY_V2
	trustData := windows.WinTrustData{
		Size:                            uint32(unsafe.Sizeof(windows.WinTrustData{})),
		UIChoice:                        windows.WTD_UI_NONE,
		RevocationChecks:                windows.WTD_REVOKE_NONE,
		UnionChoice:                     windows.WTD_CHOICE_FILE,
		FileOrCatalogOrBlobOrSgnrOrCert: unsafe.Pointer(&fileInfo),
		StateAction:                     windows.WTD_STATEACTION_VERIFY,
		ProvFlags:                       windows.WTD_REVOCATION_CHECK_NONE | windows.WTD_CACHE_ONLY_URL_RETRIEVAL,
	}
	verifyErr := windows.WinVerifyTrustEx(windows.InvalidHWND, &action, &trustData)
	if trustData.StateData != 0 {
		trustData.StateAction = windows.WTD_STATEACTION_CLOSE
		_ = windows.WinVerifyTrustEx(windows.InvalidHWND, &action, &trustData)
	}
	if verifyErr != nil {
		return fmt.Errorf("untrusted Authenticode signature: %w", verifyErr)
	}

	publisher, err := embeddedSignerPublisher(pathUTF16)
	if err != nil {
		return err
	}
	for _, allowed := range allowedPublishers {
		if strings.EqualFold(publisher, allowed) {
			return nil
		}
	}
	return fmt.Errorf("unexpected signer publisher %q", publisher)
}

func embeddedSignerPublisher(pathUTF16 *uint16) (string, error) {
	var encoding, contentType, formatType uint32
	var store, msg windows.Handle
	if err := windows.CryptQueryObject(
		windows.CERT_QUERY_OBJECT_FILE,
		unsafe.Pointer(pathUTF16),
		windows.CERT_QUERY_CONTENT_FLAG_PKCS7_SIGNED_EMBED,
		windows.CERT_QUERY_FORMAT_FLAG_BINARY,
		0,
		&encoding,
		&contentType,
		&formatType,
		&store,
		&msg,
		nil,
	); err != nil {
		return "", fmt.Errorf("read embedded signature: %w", err)
	}
	if store != 0 {
		defer windows.CertCloseStore(store, 0)
	}
	if msg != 0 {
		defer procCryptMsgClose.Call(uintptr(msg))
	}

	var certInfoSize uint32
	r1, _, callErr := procCryptMsgGetParam.Call(
		uintptr(msg),
		uintptr(cmsgSignerCertInfoParam),
		0,
		0,
		uintptr(unsafe.Pointer(&certInfoSize)),
	)
	if r1 == 0 || certInfoSize == 0 {
		return "", fmt.Errorf("query signer certificate info size: %w", callErr)
	}
	certInfoBuf := make([]byte, certInfoSize)
	r1, _, callErr = procCryptMsgGetParam.Call(
		uintptr(msg),
		uintptr(cmsgSignerCertInfoParam),
		0,
		uintptr(unsafe.Pointer(&certInfoBuf[0])),
		uintptr(unsafe.Pointer(&certInfoSize)),
	)
	if r1 == 0 {
		return "", fmt.Errorf("read signer certificate info: %w", callErr)
	}

	cert, err := windows.CertFindCertificateInStore(
		store,
		windows.X509_ASN_ENCODING|windows.PKCS_7_ASN_ENCODING,
		0,
		windows.CERT_FIND_SUBJECT_CERT,
		unsafe.Pointer(&certInfoBuf[0]),
		nil,
	)
	if err != nil || cert == nil {
		return "", fmt.Errorf("locate signer certificate: %w", err)
	}
	defer windows.CertFreeCertificateContext(cert)

	nameLen := windows.CertGetNameString(cert, windows.CERT_NAME_SIMPLE_DISPLAY_TYPE, 0, nil, nil, 0)
	if nameLen <= 1 {
		return "", errors.New("signer certificate has no display name")
	}
	nameBuf := make([]uint16, nameLen)
	windows.CertGetNameString(cert, windows.CERT_NAME_SIMPLE_DISPLAY_TYPE, 0, nil, &nameBuf[0], nameLen)
	publisher := strings.TrimSpace(windows.UTF16ToString(nameBuf))
	if publisher == "" {
		return "", errors.New("signer certificate publisher is empty")
	}
	return publisher, nil
}
