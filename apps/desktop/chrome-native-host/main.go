package main

import (
	"crypto/sha256"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"runtime"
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
		if err := verifyPeer(os.Args[2]); err != nil {
			fmt.Fprintf(os.Stderr, "opensteer-chrome-native-host: %v\n", err)
			os.Exit(1)
		}
		return
	}
	trust := hostTrust{caller: verifyCaller, server: verifySocketServer}
	if err := runHost(os.Args, os.Stdin, os.Stdout, resolveSocketPath, trust); err != nil {
		fmt.Fprintf(os.Stderr, "opensteer-chrome-native-host: %v\n", err)
		os.Exit(1)
	}
}

func runHost(
	args []string,
	stdin io.Reader,
	stdout io.Writer,
	socketPathFor func() (string, error),
	trust hostTrust,
) error {
	if len(args) < 2 || args[1] != expectedExtensionOrigin {
		return errors.New("unexpected caller origin")
	}
	// The origin argument is whatever the starting process passed; only a browser's word for it
	// counts, so a process that starts this helper itself gets nothing.
	if err := trust.caller(); err != nil {
		return fmt.Errorf("unexpected caller: %w", err)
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
	conn, err := dialDesktop(socketPath)
	if err != nil {
		return writeErrorResponse(stdout, "not-running")
	}
	defer conn.Close()
	// Whoever holds the socket path is not trusted until it proves to be this helper's own app:
	// nothing, not even the request, reaches another process.
	if err := trust.server(conn); err != nil {
		fmt.Fprintf(os.Stderr, "opensteer-chrome-native-host: %v\n", err)
		return writeErrorResponse(stdout, "unavailable")
	}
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
	config, err := os.UserConfigDir()
	if err != nil || config == "" {
		return "", errors.New("user configuration directory unavailable")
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
	directory := filepath.Join(config, appDir)
	if runtime.GOOS == "windows" {
		return desktopPipeName(directory), nil
	}
	return filepath.Join(directory, socketFilename), nil
}

// Match chromeNativeHostSocketPath: one short pipe per Desktop data
// directory, independent of the character set and length of the user path.
func desktopPipeName(directory string) string {
	digest := sha256.Sum256([]byte(strings.ToLower(filepath.Clean(directory))))
	return fmt.Sprintf(`\\.\pipe\opensteer-chrome-%x`, digest[:16])
}

func isPackagedExecutable(executable string) bool {
	cleaned := filepath.ToSlash(filepath.Clean(executable))
	return strings.Contains(cleaned, packagedHelperDirectory) || strings.HasSuffix(filepath.ToSlash(filepath.Dir(executable)), "/resources/chrome-native-host")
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
