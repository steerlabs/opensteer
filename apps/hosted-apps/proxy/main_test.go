package main

import (
	"context"
	"encoding/json"
	"io"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"
)

func freeTCPPort(t *testing.T) string {
	t.Helper()
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("allocate free port: %v", err)
	}
	defer l.Close()
	_, port, err := net.SplitHostPort(l.Addr().String())
	if err != nil {
		t.Fatalf("split host port: %v", err)
	}
	return port
}

func TestLoopbackProxyWithPythonStdlibServerAndDataVolume(t *testing.T) {
	pythonPath, err := exec.LookPath("python3")
	if err != nil {
		t.Skip("python3 not available")
	}

	workDir := t.TempDir()
	dataDir := t.TempDir()

	// Seed ./data inside the app directory, matching how a local app ships seed data.
	seedDir := filepath.Join(workDir, "data")
	if err := os.MkdirAll(seedDir, 0o755); err != nil {
		t.Fatalf("mkdir seed data: %v", err)
	}
	if err := os.WriteFile(filepath.Join(seedDir, "seed.txt"), []byte("seeded-ok"), 0o644); err != nil {
		t.Fatalf("write seed: %v", err)
	}

	// Write a Python stdlib server identical in shape to erdos-617-explorer:
	// binds strictly 127.0.0.1:$PORT, reads ./data/seed.txt, and reports headers/env.
	serverPy := `
import json, os
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

PORT = int(os.environ["PORT"])

class Handler(BaseHTTPRequestHandler):
    def log_message(self, format, *args):
        pass
    def do_GET(self):
        with open("data/seed.txt", "r", encoding="utf-8") as fh:
            seed = fh.read()
        with open("data/written.txt", "w", encoding="utf-8") as fh:
            fh.write("persisted-ok")
        payload = {
            "seed": seed,
            "hasEdgeSecretEnv": "OPENSTEER_EDGE_SECRET" in os.environ,
            "hasEdgeAuthHeader": any(k.lower().startswith("x-opensteer-") for k in self.headers.keys()),
            "appEnv": os.environ.get("APP_DEMO_FLAG", ""),
            "port": PORT,
        }
        body = json.dumps(payload).encode("utf-8")
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

ThreadingHTTPServer(("127.0.0.1", PORT), Handler).serve_forever()
`
	if err := os.WriteFile(filepath.Join(workDir, "server.py"), []byte(serverPy), 0o644); err != nil {
		t.Fatalf("write server.py: %v", err)
	}

	publicPort := freeTCPPort(t)
	appPort := freeTCPPort(t)
	secret := strings.Repeat("a", 32)

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	listeningCh := make(chan string, 1)
	errCh := make(chan error, 1)

	cfg := proxyConfig{
		publicBind:      "127.0.0.1",
		publicPort:      publicPort,
		appPort:         appPort,
		edgeSecret:      secret,
		dataDir:         dataDir,
		workDir:         workDir,
		command:         []string{pythonPath, "-B", "server.py"},
		startupWait:     10 * time.Second,
		shutdownTimeout: 3 * time.Second,
	}
	parentEnv := append(
		os.Environ(),
		"OPENSTEER_EDGE_SECRET="+secret,
		"APP_DEMO_FLAG=hello-world",
	)

	go func() {
		errCh <- runProxy(ctx, cfg, parentEnv, func(addr string) {
			listeningCh <- addr
		})
	}()

	var listenAddr string
	select {
	case listenAddr = <-listeningCh:
	case runErr := <-errCh:
		t.Fatalf("proxy exited early: %v", runErr)
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for proxy listener")
	}

	// 1. Direct request without X-Opensteer-Edge-Auth must be rejected with 403.
	resp, err := http.Get("http://" + listenAddr + "/")
	if err != nil {
		t.Fatalf("unauthenticated request failed: %v", err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 without edge auth header, got %d", resp.StatusCode)
	}

	// 2. Request with wrong secret must also be rejected with 403.
	reqBad, _ := http.NewRequest(http.MethodGet, "http://"+listenAddr+"/", nil)
	reqBad.Header.Set(edgeAuthHeader, strings.Repeat("b", 32))
	respBad, err := http.DefaultClient.Do(reqBad)
	if err != nil {
		t.Fatalf("wrong secret request failed: %v", err)
	}
	respBad.Body.Close()
	if respBad.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 with wrong edge auth header, got %d", respBad.StatusCode)
	}

	// 3. Authenticated request must reach the 127.0.0.1:$PORT Python server, strip x-opensteer-* headers,
	//    strip OPENSTEER_EDGE_SECRET from child env, and read/write through the ./data -> dataDir symlink.
	reqGood, _ := http.NewRequest(http.MethodGet, "http://"+listenAddr+"/", nil)
	reqGood.Header.Set(edgeAuthHeader, secret)
	reqGood.Header.Set("X-Opensteer-Role", "owner")
	respGood, err := http.DefaultClient.Do(reqGood)
	if err != nil {
		t.Fatalf("authenticated request failed: %v", err)
	}
	defer respGood.Body.Close()
	if respGood.StatusCode != http.StatusOK {
		body, _ := io.ReadAll(respGood.Body)
		t.Fatalf("expected 200, got %d: %s", respGood.StatusCode, string(body))
	}

	var parsed struct {
		Seed              string `json:"seed"`
		HasEdgeSecretEnv  bool   `json:"hasEdgeSecretEnv"`
		HasEdgeAuthHeader bool   `json:"hasEdgeAuthHeader"`
		AppEnv            string `json:"appEnv"`
		Port              int    `json:"port"`
	}
	if err := json.NewDecoder(respGood.Body).Decode(&parsed); err != nil {
		t.Fatalf("decode JSON: %v", err)
	}
	expectedAppPort, _ := strconv.Atoi(appPort)
	if parsed.Seed != "seeded-ok" {
		t.Fatalf("expected seeded-ok, got %q", parsed.Seed)
	}
	if parsed.HasEdgeSecretEnv {
		t.Fatal("OPENSTEER_EDGE_SECRET leaked into child process environment")
	}
	if parsed.HasEdgeAuthHeader {
		t.Fatal("x-opensteer-* header leaked into child HTTP request")
	}
	if parsed.AppEnv != "hello-world" {
		t.Fatalf("expected APP_DEMO_FLAG=hello-world, got %q", parsed.AppEnv)
	}
	if parsed.Port != expectedAppPort {
		t.Fatalf("expected child port %d, got %d", expectedAppPort, parsed.Port)
	}

	// Verify ./data/written.txt landed on the persistent volume directory.
	persisted, err := os.ReadFile(filepath.Join(dataDir, "written.txt"))
	if err != nil {
		t.Fatalf("read persisted file in volume dir: %v", err)
	}
	if strings.TrimSpace(string(persisted)) != "persisted-ok" {
		t.Fatalf("unexpected persisted content: %q", string(persisted))
	}

	// Shut down cleanly.
	cancel()
	select {
	case runErr := <-errCh:
		if runErr != nil {
			t.Fatalf("proxy shutdown error: %v", runErr)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for clean proxy shutdown")
	}
}

func TestPrepareDataLinkPreservesExistingVolumeOnRedeploy(t *testing.T) {
	workDir := t.TempDir()
	dataDir := t.TempDir()

	// Volume already has persisted user data from an earlier deploy.
	if err := os.WriteFile(filepath.Join(dataDir, "user.db"), []byte("live-user-data"), 0o644); err != nil {
		t.Fatalf("write existing volume file: %v", err)
	}
	// New deploy image includes an older ./data seed file.
	if err := os.MkdirAll(filepath.Join(workDir, "data"), 0o755); err != nil {
		t.Fatalf("mkdir seed: %v", err)
	}
	if err := os.WriteFile(filepath.Join(workDir, "data", "user.db"), []byte("stale-seed"), 0o644); err != nil {
		t.Fatalf("write stale seed: %v", err)
	}

	if err := prepareDataLink(workDir, dataDir); err != nil {
		t.Fatalf("prepareDataLink failed: %v", err)
	}

	got, err := os.ReadFile(filepath.Join(workDir, "data", "user.db"))
	if err != nil {
		t.Fatalf("read via ./data symlink: %v", err)
	}
	if string(got) != "live-user-data" {
		t.Fatalf("expected live-user-data to survive redeploy, got %q", string(got))
	}
}

func TestPrepareDataLinkRequiresUsablePersistentDirectory(t *testing.T) {
	workDir := t.TempDir()
	dataDir := t.TempDir()
	localData := filepath.Join(workDir, "data")
	if err := os.WriteFile(localData, []byte("untouched"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := prepareDataLink(workDir, ""); err != nil {
		t.Fatalf("ephemeral app must leave its files alone: %v", err)
	}
	if err := prepareDataLink(workDir, filepath.Join(dataDir, "missing")); err == nil {
		t.Fatal("started with a missing persistent data directory")
	}
	if err := prepareDataLink(workDir, dataDir); err == nil {
		t.Fatal("started when ./data was a regular file")
	}
	got, err := os.ReadFile(localData)
	if err != nil || string(got) != "untouched" {
		t.Fatalf("the app's original file changed: %q (%v)", got, err)
	}
}
