package main

import (
	"encoding/base64"
	"os"
	"path/filepath"
)

func ensureShellKeyDirectory(directory string) error {
	_, err := ensureDesktopPrivateRoot(directory)
	return err
}

func readShellKey(path string) ([]byte, error) {
	root, err := openDesktopPrivateRoot(filepath.Dir(path))
	if err != nil {
		return nil, err
	}
	defer root.close()
	result, err := executeDesktopReadFile(root, request{Path: filepath.Base(path), MaxBytes: 16 * 1024})
	if err != nil {
		if isWindowsNotFound(err) {
			return nil, os.ErrNotExist
		}
		return nil, err
	}
	return base64.StdEncoding.DecodeString(result.ContentBase64)
}

func writeAtomicFile(path string, content []byte, _ os.FileMode) error {
	root, err := openDesktopPrivateRoot(filepath.Dir(path))
	if err != nil {
		return err
	}
	defer root.close()
	private := filepath.Base(path) == shellHostKeyName
	_, err = executeDesktopWriteFile(root, request{Path: filepath.Base(path), Content: base64.StdEncoding.EncodeToString(content)}, private)
	// Concurrent first starts must pin the same key. The caller reopens and
	// verifies the winning file through the private directory.
	if private && err != nil {
		if code, _ := publicError(err); code == "already-exists" {
			return nil
		}
	}
	return err
}
