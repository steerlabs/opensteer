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

func TestPrivatePreview(t *testing.T) {
	if _, err := exec.LookPath("python3"); err != nil {
		t.Skip(err)
	}
	for _, check := range []string{"pass", "fail", "read-only"} {
		t.Run(check, func(t *testing.T) {
			dir := t.TempDir()
			t.Chdir(dir)
			start := `exec python3 -m http.server "$PORT" --bind 127.0.0.1`
			command := `test -z "$OPENSTEER_EDGE_SECRET" && echo hello > ./data/entry && python3 -c 'import os,urllib.request; assert urllib.request.urlopen("http://127.0.0.1:"+os.environ["PORT"]+"/data/entry").read().strip()==b"hello"'`
			if check == "read-only" {
				if err := os.WriteFile("index.html", []byte("fixture"), 0o444); err != nil {
					t.Fatal(err)
				}
				if err := os.Chmod(dir, 0o555); err != nil {
					t.Fatal(err)
				}
				t.Cleanup(func() { _ = os.Chmod(dir, 0o755) })
				command += ` && test "$(cat index.html)" = fixture`
			}
			if check == "fail" {
				command += "; exit 29"
			}
			err := runMain([]string{"--preview", start, command}, os.Environ())
			if check != "fail" && err != nil {
				t.Fatal(err)
			}
			if check == "fail" && (err == nil || !strings.Contains(err.Error(), "29")) {
				t.Fatalf("expected failed check, got %v", err)
			}
			if _, err := os.Stat("data/entry"); !os.IsNotExist(err) {
				t.Fatal("preview data survived")
			}
		})
	}
}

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

// Each boot gets a new application directory. Only the volume crosses boots.
func TestSQLiteAcrossColdBootUpdateRollbackAndRestore(t *testing.T) {
	python, err := exec.LookPath("python3")
	if err != nil {
		t.Skip("python3 not available")
	}
	volume, restored := t.TempDir(), t.TempDir()
	const app = `
import os, sqlite3
from http.server import BaseHTTPRequestHandler, HTTPServer
class Handler(BaseHTTPRequestHandler):
    def log_message(self, *args): pass
    def do_GET(self):
        with sqlite3.connect("data/app.db") as db:
            db.execute("create table if not exists notes (value text)")
            if self.command == "POST":
                db.execute("insert into notes values (?)", (os.environ["RELEASE"],))
            rows = "".join(row[0] for row in db.execute("select value from notes order by rowid"))
        self.send_response(404 if os.environ["RELEASE"] == "bad" else 200)
        self.end_headers()
        self.wfile.write(rows.encode())
    do_POST = do_GET
HTTPServer(("127.0.0.1", int(os.environ["PORT"])), Handler).serve_forever()
`
	boot := func(release, dir, method, want string) {
		t.Helper()
		start := time.Now()
		secret := strings.Repeat("s", 32)
		cfg := proxyConfig{
			publicBind: "127.0.0.1", publicPort: freeTCPPort(t), appPort: freeTCPPort(t),
			edgeSecret: secret, dataDir: dir, workDir: t.TempDir(),
			command:     []string{python, "-B", "-c", app},
			startupWait: 5 * time.Second, shutdownTimeout: 3 * time.Second,
		}
		ctx, cancel := context.WithCancel(context.Background())
		ready := make(chan string, 1)
		done := make(chan error, 1)
		go func() {
			done <- runProxy(ctx, cfg, append(os.Environ(), "RELEASE="+release), func(addr string) { ready <- addr })
		}()
		defer cancel()
		var addr string
		select {
		case addr = <-ready:
		case err := <-done:
			t.Fatalf("boot failed: %v", err)
		case <-time.After(5 * time.Second):
			t.Fatal("proxy did not start")
		}
		client := &http.Client{Timeout: 6 * time.Second}
		request := func(verb, path string, code int) string {
			t.Helper()
			req, err := http.NewRequest(verb, "http://"+addr+path, nil)
			if err != nil {
				t.Fatal(err)
			}
			req.Header.Set(edgeAuthHeader, secret)
			resp, err := client.Do(req)
			if err != nil {
				t.Fatal(err)
			}
			defer resp.Body.Close()
			body, err := io.ReadAll(resp.Body)
			if err != nil || resp.StatusCode != code {
				t.Fatalf("%s %s: got %d %s, %v", release, path, resp.StatusCode, body, err)
			}
			return string(body)
		}
		if release == "bad" {
			request("GET", "/.well-known/opensteer-app-ready", 503)
		} else {
			if got := request(method, "/", 200); got != want {
				t.Fatalf("release %s: got %q, want %q", release, got, want)
			}
			cold := time.Since(start)
			start = time.Now()
			if got := request("GET", "/", 200); got != want {
				t.Fatal(got)
			}
			t.Logf("local %s first response %s, warm read %s", release, cold, time.Since(start))
			request("GET", "/.well-known/opensteer-app-ready", 204)
		}
		cancel()
		select {
		case err := <-done:
			if err != nil {
				t.Fatal(err)
			}
		case <-time.After(5 * time.Second):
			t.Fatal("proxy did not stop")
		}
	}
	boot("A", volume, "POST", "A")
	boot("A", volume, "GET", "A")
	backup := exec.Command(python, "-c", `
import sqlite3,sys
src,dst=map(sqlite3.connect,sys.argv[1:])
src.backup(dst)
assert dst.execute("pragma integrity_check").fetchall()==[("ok",)]
assert dst.execute("select value from notes").fetchall()==[("A",)]
`, filepath.Join(volume, "app.db"), filepath.Join(restored, "app.db"))
	if out, err := backup.CombinedOutput(); err != nil {
		t.Fatalf("backup: %v %s", err, out)
	}
	boot("B", volume, "POST", "AB")
	boot("bad", volume, "GET", "")
	boot("A", volume, "GET", "AB")
	boot("A", restored, "GET", "A")
	boot("A", volume, "GET", "AB")
}
