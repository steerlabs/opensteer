//go:build windows

package main

import (
	"encoding/base64"
	"errors"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"

	"golang.org/x/sys/windows"
)

func TestWindowsWorkspaceOperationsAndIdentity(t *testing.T) {
	workspace := t.TempDir()
	if err := os.Mkdir(filepath.Join(workspace, "docs"), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(workspace, "docs", "a.txt"), []byte("Needle one\nneedle two\n"), 0600); err != nil {
		t.Fatal(err)
	}
	restoreACL := denyDeleteForCurrentUser(t, filepath.Join(workspace, "docs", "a.txt"))
	defer restoreACL()

	identity, err := executeWindowsTest(request{Operation: "directory-identity", Path: ".", Root: workspace})
	if err != nil {
		t.Fatal(err)
	}
	firstIdentity := identity.(directoryIdentityResult)
	if firstIdentity.Kind != "windows" || len(firstIdentity.FileID) != 32 || firstIdentity.VolumeID == "" {
		t.Fatalf("unexpected Windows directory identity: %#v", firstIdentity)
	}
	filesPage, err := executeWindowsTest(request{
		ExpectedRootIdentity: &firstIdentity,
		Limit:                10,
		Operation:            "files-list",
		PathSegmentsBase64:   []string{base64.RawURLEncoding.EncodeToString([]byte("docs"))},
		Root:                 workspace,
	})
	if err != nil {
		t.Fatal(err)
	}
	filesEntries := filesPage.(filesListResult).Entries
	if len(filesEntries) != 1 || filesEntries[0].NameBase64 != base64.RawURLEncoding.EncodeToString([]byte("a.txt")) {
		t.Fatalf("unexpected Windows Files page: %#v", filesPage)
	}
	filesRead, err := executeWindowsTest(request{
		ExpectedRootIdentity: &firstIdentity,
		MaxBytes:             100,
		Operation:            "files-read-range",
		PathSegmentsBase64: []string{
			base64.RawURLEncoding.EncodeToString([]byte("docs")),
			filesEntries[0].NameBase64,
		},
		Root: workspace,
	})
	if err != nil {
		t.Fatal(err)
	}
	filesContent, err := base64.StdEncoding.DecodeString(filesRead.(filesReadRangeResult).ContentBase64)
	if err != nil || string(filesContent) != "Needle one\nneedle two\n" {
		t.Fatalf("unexpected Windows Files read: %q, %v", filesContent, err)
	}

	listed, err := executeWindowsTest(request{MaxDepth: 2, MaxEntries: 100, Operation: "list", Path: ".", Root: workspace})
	if err != nil {
		t.Fatal(err)
	}
	entries := listed.(listResult).Entries
	if len(entries) != 2 || entries[0].Path != "docs" || entries[1].Path != "docs/a.txt" {
		t.Fatalf("unexpected listing: %#v", entries)
	}

	read, err := executeWindowsTest(request{Operation: "read", Path: "docs/a.txt", Root: workspace})
	if err != nil {
		t.Fatal(err)
	}
	content, err := base64.StdEncoding.DecodeString(read.(readResult).ContentBase64)
	if err != nil || string(content) != "Needle one\nneedle two\n" {
		t.Fatalf("unexpected read: %q, %v", content, err)
	}
	restoreACL()

	if _, err := executeWindowsTest(request{Content: "created", Operation: "write", Path: "nested/work/new.txt", Root: workspace}); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(filepath.Join(workspace, "CaseDir"), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(workspace, "CaseDir", "Mixed.TXT"), []byte("case-insensitive"), 0600); err != nil {
		t.Fatal(err)
	}
	caseRead, err := executeWindowsTest(request{Operation: "read", Path: "casedir/mixed.txt", Root: workspace})
	if err != nil {
		t.Fatal(err)
	}
	caseContent, err := base64.StdEncoding.DecodeString(caseRead.(readResult).ContentBase64)
	if err != nil || string(caseContent) != "case-insensitive" {
		t.Fatalf("case-insensitive lookup failed: %q, %v", caseContent, err)
	}
	if _, err := executeWindowsTest(request{NewText: "center", OldText: "Needle", Operation: "replace", Path: "docs/a.txt", Root: workspace}); err != nil {
		t.Fatal(err)
	}
	updated, err := os.ReadFile(filepath.Join(workspace, "docs", "a.txt"))
	if err != nil || !strings.HasPrefix(string(updated), "center one") {
		t.Fatalf("unexpected replacement: %q, %v", updated, err)
	}

	original := workspace + ".original"
	if err := os.Rename(workspace, original); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(workspace, 0700); err != nil {
		t.Fatal(err)
	}
	replacement, err := executeWindowsTest(request{Operation: "directory-identity", Path: ".", Root: workspace})
	if err != nil {
		t.Fatal(err)
	}
	if replacement.(directoryIdentityResult) == firstIdentity {
		t.Fatal("directory replacement kept the same Windows volume/file identity")
	}
}

func TestWindowsDesktopPrivateAuthorityAppliesStrictACLAndPinsRoot(t *testing.T) {
	rootPath := filepath.Join(ordinaryParent(t), "Opensteer")
	createdValue, err := executeWithRootPolicy(request{
		Operation: "desktop-ensure-root", Root: rootPath, RootPolicy: "desktop-private",
	}, true)
	if err != nil {
		t.Fatal(err)
	}
	created := createdValue.(desktopPrivateRootResult)
	if !created.Created || created.Identity.Kind != "windows" {
		t.Fatalf("unexpected Desktop root: %#v", created)
	}
	requestFor := func(operation, relativePath string) request {
		return request{
			ExpectedRootIdentity: &created.Identity,
			Operation:            operation,
			Path:                 relativePath,
			Root:                 rootPath,
			RootPolicy:           "desktop-private",
		}
	}
	if _, err := executeWithRootPolicy(requestFor("desktop-ensure-directory", "private"), true); err != nil {
		t.Fatal(err)
	}
	create := requestFor("desktop-create-file", "private/secret.json")
	create.Content = base64.StdEncoding.EncodeToString([]byte("secret"))
	if _, err := executeWithRootPolicy(create, true); err != nil {
		t.Fatal(err)
	}
	root, err := openDesktopPrivateRoot(rootPath)
	if err != nil {
		t.Fatal(err)
	}
	handle, _, err := root.openDesktopNode([]string{"private", "secret.json"}, false)
	if err != nil {
		root.close()
		t.Fatal(err)
	}
	if err := assertDesktopPrivateNode(handle, false); err != nil {
		closeNode(handle)
		root.close()
		t.Fatal(err)
	}
	closeNode(handle)
	root.close()

	// The stand-in is itself a private root, so only its identity differs from the pinned one.
	standIn := rootPath + ".stand-in"
	if _, err := executeWithRootPolicy(request{
		Operation: "desktop-ensure-root", Root: standIn, RootPolicy: "desktop-private",
	}, true); err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(rootPath, rootPath+".original"); err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(standIn, rootPath); err != nil {
		t.Fatal(err)
	}
	read := requestFor("desktop-read-file", "private/secret.json")
	read.MaxBytes = 32
	if _, err := executeWithRootPolicy(read, true); !hasHelperCode(err, "root-replaced") {
		t.Fatalf("Desktop private authority accepted a replaced root: %v", err)
	}
}

func TestWindowsDesktopPrivateRootBootstrapsBelowAnOrdinaryParent(t *testing.T) {
	parent := ordinaryParent(t)
	parentBefore := securityDescriptorString(t, parent)
	rootPath := filepath.Join(parent, "Opensteer", "harness-state", "trigger-programs")
	ensure := func(path string) (desktopPrivateRootResult, error) {
		value, err := executeWithRootPolicy(request{
			Operation: "desktop-ensure-root", Root: path, RootPolicy: "desktop-private",
		}, true)
		if err != nil {
			return desktopPrivateRootResult{}, err
		}
		return value.(desktopPrivateRootResult), nil
	}

	first, err := ensure(rootPath)
	if err != nil {
		t.Fatal(err)
	}
	if !first.Created {
		t.Fatalf("missing Desktop root was not reported as created: %#v", first)
	}
	for path := rootPath; path != parent; path = filepath.Dir(path) {
		assertPrivateDirectory(t, path)
	}
	second, err := ensure(rootPath)
	if err != nil {
		t.Fatal(err)
	}
	if second.Created || second.Identity != first.Identity {
		t.Fatalf("existing private root was not accepted as the same root: %#v then %#v", first, second)
	}

	ordinaryRoot := filepath.Join(parent, "ordinary")
	if err := os.Mkdir(ordinaryRoot, 0700); err != nil {
		t.Fatal(err)
	}
	ordinaryBefore := securityDescriptorString(t, ordinaryRoot)
	if _, err := ensure(ordinaryRoot); !hasHelperCode(err, "unsafe-permissions") {
		t.Fatalf("existing non-private root was accepted: %v", err)
	}
	if after := securityDescriptorString(t, ordinaryRoot); after != ordinaryBefore {
		t.Fatalf("refused root ACL changed from %s to %s", ordinaryBefore, after)
	}
	if after := securityDescriptorString(t, parent); after != parentBefore {
		t.Fatalf("ordinary parent ACL changed from %s to %s", parentBefore, after)
	}
}

func TestWindowsDesktopPrivateRootBootstrapRemovesWhatItMadeOnFailure(t *testing.T) {
	parent := ordinaryParent(t)
	handle, err := openAbsoluteDirectory(parent)
	if err != nil {
		t.Fatal(err)
	}
	stat, err := statForHandle(handle, false)
	if err != nil {
		windows.CloseHandle(handle)
		t.Fatal(err)
	}
	root := &filesystemRoot{containment: platformContainment, handle: handle, volumeID: stat.identity.volumeID}
	defer root.close()
	// NTFS refuses "?" in a name, so the third component fails after two were made.
	if _, err := root.bootstrapDesktopPrivateRoot([]string{"Opensteer", "private", "invalid?name"}); err == nil {
		t.Fatal("bootstrap accepted a name NTFS cannot create")
	}
	entries, err := os.ReadDir(parent)
	if err != nil {
		t.Fatal(err)
	}
	if len(entries) != 0 {
		t.Fatalf("failed bootstrap left %d entries behind", len(entries))
	}
}

// ordinaryParent is a folder that, like %APPDATA% or a checkout, inherits its
// ACL and also lets every local user read it.
func ordinaryParent(t *testing.T) string {
	t.Helper()
	parent := t.TempDir()
	descriptor, err := windows.GetNamedSecurityInfo(parent, windows.SE_FILE_OBJECT, windows.DACL_SECURITY_INFORMATION)
	if err != nil {
		t.Fatal(err)
	}
	original, _, err := descriptor.DACL()
	if err != nil {
		t.Fatal(err)
	}
	users, err := windows.CreateWellKnownSid(windows.WinBuiltinUsersSid)
	if err != nil {
		t.Fatal(err)
	}
	var pinner runtime.Pinner
	pinner.Pin(users)
	defer pinner.Unpin()
	granted, err := windows.ACLFromEntries([]windows.EXPLICIT_ACCESS{{
		AccessPermissions: windows.GENERIC_READ | windows.GENERIC_EXECUTE,
		AccessMode:        windows.GRANT_ACCESS,
		Inheritance:       windows.SUB_CONTAINERS_AND_OBJECTS_INHERIT,
		Trustee: windows.TRUSTEE{
			TrusteeForm:  windows.TRUSTEE_IS_SID,
			TrusteeType:  windows.TRUSTEE_IS_WELL_KNOWN_GROUP,
			TrusteeValue: windows.TrusteeValueFromSID(users),
		},
	}}, original)
	if err != nil {
		t.Fatal(err)
	}
	if err := windows.SetNamedSecurityInfo(parent, windows.SE_FILE_OBJECT, windows.DACL_SECURITY_INFORMATION, nil, nil, granted, nil); err != nil {
		t.Fatal(err)
	}
	runtime.KeepAlive(descriptor)
	return parent
}

func securityDescriptorString(t *testing.T, path string) string {
	t.Helper()
	descriptor, err := windows.GetNamedSecurityInfo(
		path,
		windows.SE_FILE_OBJECT,
		windows.OWNER_SECURITY_INFORMATION|windows.DACL_SECURITY_INFORMATION,
	)
	if err != nil {
		t.Fatal(err)
	}
	return descriptor.String()
}

func assertPrivateDirectory(t *testing.T, path string) {
	t.Helper()
	encoded, err := windows.UTF16PtrFromString(path)
	if err != nil {
		t.Fatal(err)
	}
	handle, err := windows.CreateFile(
		encoded,
		windows.READ_CONTROL,
		windows.FILE_SHARE_READ|windows.FILE_SHARE_WRITE|windows.FILE_SHARE_DELETE,
		nil,
		windows.OPEN_EXISTING,
		windows.FILE_FLAG_BACKUP_SEMANTICS|windows.FILE_FLAG_OPEN_REPARSE_POINT,
		0,
	)
	if err != nil {
		t.Fatal(err)
	}
	defer windows.CloseHandle(handle)
	if err := assertDesktopPrivateNode(handle, true); err != nil {
		t.Fatalf("%s is not private: %v", path, err)
	}
}

func denyDeleteForCurrentUser(t *testing.T, path string) func() {
	t.Helper()
	descriptor, err := windows.GetNamedSecurityInfo(
		path,
		windows.SE_FILE_OBJECT,
		windows.DACL_SECURITY_INFORMATION,
	)
	if err != nil {
		t.Fatal(err)
	}
	original, _, err := descriptor.DACL()
	if err != nil {
		t.Fatal(err)
	}
	user, err := windows.GetCurrentProcessToken().GetTokenUser()
	if err != nil {
		t.Fatal(err)
	}
	var pinner runtime.Pinner
	pinner.Pin(user.User.Sid)
	access := []windows.EXPLICIT_ACCESS{{
		AccessPermissions: windows.DELETE,
		AccessMode:        windows.DENY_ACCESS,
		Trustee: windows.TRUSTEE{
			TrusteeForm:  windows.TRUSTEE_IS_SID,
			TrusteeType:  windows.TRUSTEE_IS_USER,
			TrusteeValue: windows.TrusteeValueFromSID(user.User.Sid),
		},
	}}
	denied, err := windows.ACLFromEntries(access, original)
	if err != nil {
		pinner.Unpin()
		t.Fatal(err)
	}
	if err := windows.SetNamedSecurityInfo(
		path,
		windows.SE_FILE_OBJECT,
		windows.DACL_SECURITY_INFORMATION,
		nil,
		nil,
		denied,
		nil,
	); err != nil {
		pinner.Unpin()
		t.Fatal(err)
	}
	restored := false
	return func() {
		if restored {
			return
		}
		restored = true
		if err := windows.SetNamedSecurityInfo(
			path,
			windows.SE_FILE_OBJECT,
			windows.DACL_SECURITY_INFORMATION,
			nil,
			nil,
			original,
			nil,
		); err != nil {
			t.Errorf("restore test file ACL: %v", err)
		}
		runtime.KeepAlive(descriptor)
		pinner.Unpin()
	}
}

func TestWindowsRejectsReparsePointsAndAmbiguousNames(t *testing.T) {
	workspace := t.TempDir()
	outside := t.TempDir()
	if err := os.WriteFile(filepath.Join(outside, "outside.txt"), []byte("outside"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(outside, filepath.Join(workspace, "escape")); err == nil {
		_, readErr := executeWindowsTest(request{Operation: "read", Path: "escape/outside.txt", Root: workspace})
		if readErr == nil {
			t.Fatal("directory reparse point escaped the Workspace")
		}
		identity, identityErr := executeWindowsTest(request{Operation: "directory-identity", Path: ".", Root: workspace})
		if identityErr != nil {
			t.Fatal(identityErr)
		}
		expected := identity.(directoryIdentityResult)
		_, filesErr := executeWindowsTest(request{
			ExpectedRootIdentity: &expected,
			MaxBytes:             100,
			Operation:            "files-read-range",
			PathSegmentsBase64: []string{
				base64.RawURLEncoding.EncodeToString([]byte("escape")),
				base64.RawURLEncoding.EncodeToString([]byte("outside.txt")),
			},
			Root: workspace,
		})
		if filesErr == nil {
			t.Fatal("Windows Files read followed a directory reparse point")
		}
	}

	invalid := []string{
		`..\outside.txt`,
		`docs\outside.txt`,
		`target.txt:alternate`,
		`CON`,
		`con.txt`,
		`COM¹.log`,
		`Lpt9.data`,
		`CONIN$`,
		`file.`,
		`file `,
	}
	for _, candidate := range invalid {
		_, err := executeWindowsTest(request{Operation: "read", Path: candidate, Root: workspace})
		var typed *helperError
		if !errors.As(err, &typed) || (typed.code != "invalid-path" && typed.code != "outside-workspace") {
			t.Fatalf("Windows path %q was not rejected before filesystem access: %v", candidate, err)
		}
	}
}

func TestWindowsVolumeAndNamespaceValidation(t *testing.T) {
	validVolumes := []string{`C:`, `z:`, `\\server\share`, `\\server.example\share$`}
	for _, volume := range validVolumes {
		if !validWindowsVolumeName(volume) {
			t.Fatalf("expected valid Windows volume %q", volume)
		}
	}
	invalidVolumes := []string{"", `C`, `1:`, `\\server`, `\\server\`, `\\server\share\extra`, `\\?\C:`}
	for _, volume := range invalidVolumes {
		if validWindowsVolumeName(volume) {
			t.Fatalf("accepted invalid Windows volume %q", volume)
		}
	}
	deviceNamespaces := []string{
		`\\?\C:\workspaces`,
		`//?/C:/workspaces`,
		`\\.\C:\workspaces`,
		`\??\C:\workspaces`,
		`\\??\C:\workspaces`,
		`\Device\HarddiskVolume1\workspaces`,
		`\\GLOBALROOT\Device\HarddiskVolume1\workspaces`,
	}
	for _, candidate := range deviceNamespaces {
		if !hasWindowsDeviceNamespace(strings.ReplaceAll(candidate, "/", `\`)) {
			t.Fatalf("device namespace %q was not rejected", candidate)
		}
	}
}

func TestWindowsIsolatedRootsRequireAVolumeBoundary(t *testing.T) {
	workspace := t.TempDir()
	_, err := execute(request{MaxDepth: 1, MaxEntries: 1, Operation: "list", Path: ".", Root: workspace, RootPolicy: "isolated-mount"})
	if !hasHelperCode(err, "root-not-mount") {
		t.Fatalf("ordinary Windows directory was accepted as an isolated mount: %v", err)
	}
}

func executeWindowsTest(input request) (any, error) {
	input.RootPolicy = "managed-local"
	return executeWithRootPolicy(input, true)
}

func hasHelperCode(err error, code string) bool {
	var typed *helperError
	return errors.As(err, &typed) && typed.code == code
}

func TestWindowsDirectoryLockContention(t *testing.T) {
	path := t.TempDir()
	first, err := openFilesystemRoot(path, false)
	if err != nil {
		t.Fatal(err)
	}
	defer first.close()
	second, err := openFilesystemRoot(path, false)
	if err != nil {
		t.Fatal(err)
	}
	defer second.close()
	if err := lockDirectory(first.handle); err != nil {
		t.Fatal(err)
	}
	ready := make(chan struct{})
	acquired := make(chan error, 1)
	go func() {
		close(ready)
		acquired <- lockDirectory(second.handle)
	}()
	<-ready
	select {
	case err := <-acquired:
		unlockDirectory(first.handle)
		unlockDirectory(second.handle)
		t.Fatalf("contender did not wait: %v", err)
	case <-time.After(150 * time.Millisecond):
	}
	go unlockDirectory(first.handle)
	select {
	case err := <-acquired:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("lock was not released")
	}
	unlockDirectory(second.handle)
	directoryLocks.Lock()
	defer directoryLocks.Unlock()
	if len(directoryLocks.values) != 0 {
		t.Fatal("leaked directory lock handles")
	}
}

func TestWindowsDirectoryLockProcessExit(t *testing.T) {
	const key = "OPENSTEER_TEST_LOCK_ROOT"
	if path := os.Getenv(key); path != "" {
		root, err := openFilesystemRoot(path, false)
		if err != nil {
			t.Fatal(err)
		}
		if err := lockDirectory(root.handle); err != nil {
			t.Fatal(err)
		}
		_, _ = os.Stdout.Write([]byte{1})
		time.Sleep(time.Minute)
		return
	}
	path := t.TempDir()
	// A child with a scrubbed cache path and a different temp directory must
	// still contend with the parent's lock for the same user.
	t.Setenv("LOCALAPPDATA", t.TempDir())
	childTemp := t.TempDir()
	cmd := exec.Command(os.Args[0], "-test.run=^TestWindowsDirectoryLockProcessExit$")
	cmd.Env = append(os.Environ(), key+"="+path, "LOCALAPPDATA=", "TEMP="+childTemp, "TMP="+childTemp)
	out, err := cmd.StdoutPipe()
	if err != nil {
		t.Fatal(err)
	}
	if err = cmd.Start(); err != nil {
		t.Fatal(err)
	}
	defer cmd.Process.Kill()
	var ready [1]byte
	if _, err = io.ReadFull(out, ready[:]); err != nil || ready[0] != 1 {
		t.Fatalf("child did not acquire lock: %v", err)
	}
	root, err := openFilesystemRoot(path, false)
	if err != nil {
		t.Fatal(err)
	}
	defer root.close()
	acquired := make(chan error, 1)
	go func() { acquired <- lockDirectory(root.handle) }()
	select {
	case err := <-acquired:
		t.Fatalf("lock was not process exclusive: %v", err)
	case <-time.After(150 * time.Millisecond):
	}
	if err := cmd.Process.Kill(); err != nil {
		t.Fatal(err)
	}
	_ = cmd.Wait()
	select {
	case err := <-acquired:
		if err != nil {
			t.Fatal(err)
		}
		unlockDirectory(root.handle)
	case <-time.After(5 * time.Second):
		t.Fatal("kernel failed to release orphaned lock")
	}
}
