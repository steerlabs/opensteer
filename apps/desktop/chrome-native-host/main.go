package main

import (
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"os"
	"path/filepath"
	"strings"
	"time"
)

const (
	expectedExtensionOrigin = "chrome-extension://oikoblakkddmchfnkdmhfcnljnadohkp/"
	socketEnvVar            = "OPENSTEER_CHROME_NATIVE_SOCKET"
	socketFilename          = "chrome-native.sock"
	maxRequestBytes         = 16 * 1024
	maxResponseBytes        = 64 * 1024
	dialTimeout             = 3 * time.Second
	ioTimeout               = 15 * time.Second
)

func main() {
	if len(os.Args) >= 2 && os.Args[1] == "--verify-peer" {
		if len(os.Args) != 3 {
			fmt.Fprintln(os.Stderr, "usage: opensteer-chrome-native-host --verify-peer <expected-executable>")
			os.Exit(2)
		}
		if err := verifyUnixPeer(3, os.Args[2]); err != nil {
			fmt.Fprintf(os.Stderr, "opensteer-chrome-native-host: %v\n", err)
			os.Exit(1)
		}
		return
	}
	if err := runHost(os.Args, os.Stdin, os.Stdout, resolveSocketPath); err != nil {
		fmt.Fprintf(os.Stderr, "opensteer-chrome-native-host: %v\n", err)
		os.Exit(1)
	}
}

func runHost(
	args []string,
	stdin io.Reader,
	stdout io.Writer,
	socketPathFor func() (string, error),
) error {
	if len(args) < 2 || args[1] != expectedExtensionOrigin {
		return errors.New("unexpected caller origin")
	}
	payload, err := readFrame(stdin, binary.NativeEndian, maxRequestBytes)
	if err != nil {
		return fmt.Errorf("read request: %w", err)
	}
	if !json.Valid(payload) {
		return writeErrorResponse(stdout, "unavailable")
	}
	socketPath, err := socketPathFor()
	if err != nil {
		return writeErrorResponse(stdout, "not-running")
	}
	conn, err := net.DialTimeout("unix", socketPath, dialTimeout)
	if err != nil {
		return writeErrorResponse(stdout, "not-running")
	}
	defer conn.Close()
	_ = conn.SetDeadline(time.Now().Add(ioTimeout))
	if err := writeFrame(conn, binary.BigEndian, payload); err != nil {
		return writeErrorResponse(stdout, "unavailable")
	}
	reply, err := readFrame(conn, binary.BigEndian, maxResponseBytes)
	if err != nil || !json.Valid(reply) {
		return writeErrorResponse(stdout, "unavailable")
	}
	return writeFrame(stdout, binary.NativeEndian, reply)
}

func resolveSocketPath() (string, error) {
	if override := strings.TrimSpace(os.Getenv(socketEnvVar)); override != "" {
		return override, nil
	}
	home, err := os.UserHomeDir()
	if err != nil || home == "" {
		return "", errors.New("home directory unavailable")
	}
	executable, err := os.Executable()
	if err == nil {
		if resolved, resolveErr := filepath.EvalSymlinks(executable); resolveErr == nil {
			executable = resolved
		}
	}
	appDir := "Opensteer Development"
	if isPackagedExecutable(executable) {
		appDir = "Opensteer"
	}
	return filepath.Join(home, "Library", "Application Support", appDir, socketFilename), nil
}

func isPackagedExecutable(executable string) bool {
	cleaned := filepath.ToSlash(filepath.Clean(executable))
	return strings.Contains(cleaned, ".app/Contents/Resources/chrome-native-host/")
}

func writeErrorResponse(w io.Writer, reason string) error {
	body, err := json.Marshal(struct {
		OK     bool   `json:"ok"`
		Reason string `json:"reason"`
	}{
		OK:     false,
		Reason: reason,
	})
	if err != nil {
		return err
	}
	return writeFrame(w, binary.NativeEndian, body)
}

func readFrame(r io.Reader, order binary.ByteOrder, maxBytes uint32) ([]byte, error) {
	var header [4]byte
	if _, err := io.ReadFull(r, header[:]); err != nil {
		return nil, err
	}
	length := order.Uint32(header[:])
	if length == 0 || length > maxBytes {
		return nil, fmt.Errorf("invalid frame length %d", length)
	}
	body := make([]byte, length)
	if _, err := io.ReadFull(r, body); err != nil {
		return nil, err
	}
	return body, nil
}

func writeFrame(w io.Writer, order binary.ByteOrder, body []byte) error {
	var header [4]byte
	order.PutUint32(header[:], uint32(len(body)))
	if _, err := w.Write(header[:]); err != nil {
		return err
	}
	_, err := w.Write(body)
	return err
}
