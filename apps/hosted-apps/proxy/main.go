package main

import (
	"context"
	"crypto/subtle"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httputil"
	"net/url"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"time"
)

const (
	edgeAuthHeader         = "X-Opensteer-Edge-Auth"
	defaultPublicBind      = "0.0.0.0"
	defaultPublicPort      = "8080"
	defaultAppPort         = "49152"
	defaultStartupWait     = 15 * time.Second
	defaultShutdownTimeout = 5 * time.Second
)

type proxyConfig struct {
	publicBind      string
	publicPort      string
	appPort         string
	edgeSecret      string
	dataDir         string
	workDir         string
	command         []string
	startupWait     time.Duration
	shutdownTimeout time.Duration
}

func main() {
	if err := runMain(os.Args[1:], os.Environ()); err != nil {
		fmt.Fprintf(os.Stderr, "opensteer-app-proxy: %v\n", err)
		os.Exit(1)
	}
}

func parseConfig(args []string, envMap map[string]string) (proxyConfig, error) {
	publicBind := strings.TrimSpace(envMap["OPENSTEER_PUBLIC_BIND"])
	if publicBind == "" {
		publicBind = defaultPublicBind
	}
	publicPort := strings.TrimSpace(envMap["OPENSTEER_PUBLIC_PORT"])
	if publicPort == "" {
		publicPort = defaultPublicPort
	}
	appPort := strings.TrimSpace(envMap["OPENSTEER_APP_PORT"])
	if appPort == "" {
		appPort = defaultAppPort
	}
	if _, err := parsePort(publicPort); err != nil {
		return proxyConfig{}, fmt.Errorf("invalid OPENSTEER_PUBLIC_PORT: %w", err)
	}
	if _, err := parsePort(appPort); err != nil {
		return proxyConfig{}, fmt.Errorf("invalid OPENSTEER_APP_PORT: %w", err)
	}
	if publicPort == appPort {
		return proxyConfig{}, fmt.Errorf("OPENSTEER_PUBLIC_PORT and OPENSTEER_APP_PORT must differ")
	}

	edgeSecret := envMap["OPENSTEER_EDGE_SECRET"]
	if len(edgeSecret) < 16 {
		return proxyConfig{}, errors.New("OPENSTEER_EDGE_SECRET must be set (at least 16 chars)")
	}

	cmdArgs := args
	if len(cmdArgs) > 0 && cmdArgs[0] == "--" {
		cmdArgs = cmdArgs[1:]
	}
	if len(cmdArgs) == 0 {
		if shellCmd := strings.TrimSpace(envMap["OPENSTEER_APP_COMMAND"]); shellCmd != "" {
			cmdArgs = []string{"/bin/sh", "-c", shellCmd}
		}
	}
	if len(cmdArgs) == 0 {
		return proxyConfig{}, errors.New("missing app command (pass args or set OPENSTEER_APP_COMMAND)")
	}

	workDir, err := os.Getwd()
	if err != nil {
		return proxyConfig{}, fmt.Errorf("resolve working directory: %w", err)
	}
	dataDir := strings.TrimSpace(envMap["OPENSTEER_DATA_DIR"])

	return proxyConfig{
		publicBind:      publicBind,
		publicPort:      publicPort,
		appPort:         appPort,
		edgeSecret:      edgeSecret,
		dataDir:         dataDir,
		workDir:         workDir,
		command:         cmdArgs,
		startupWait:     defaultStartupWait,
		shutdownTimeout: defaultShutdownTimeout,
	}, nil
}

func parsePort(raw string) (int, error) {
	port, err := strconv.Atoi(raw)
	if err != nil || port < 1 || port > 65535 {
		return 0, fmt.Errorf("port %q out of range", raw)
	}
	return port, nil
}

func envSliceToMap(env []string) map[string]string {
	out := make(map[string]string, len(env))
	for _, entry := range env {
		if key, val, ok := strings.Cut(entry, "="); ok {
			out[key] = val
		}
	}
	return out
}

func buildChildEnv(parentEnv []string, appPort, dataDir string) []string {
	blocked := map[string]struct{}{
		"OPENSTEER_EDGE_SECRET": {},
		"OPENSTEER_PUBLIC_PORT": {},
		"OPENSTEER_PUBLIC_BIND": {},
		"OPENSTEER_APP_PORT":    {},
		"OPENSTEER_APP_COMMAND": {},
		"OPENSTEER_DATA_DIR":    {},
		"PORT":                  {},
		"HOST":                  {},
		"DATA_DIR":              {},
	}
	out := make([]string, 0, len(parentEnv)+3)
	for _, entry := range parentEnv {
		key, _, ok := strings.Cut(entry, "=")
		if !ok {
			continue
		}
		if _, skip := blocked[key]; skip {
			continue
		}
		out = append(out, entry)
	}
	out = append(out, "PORT="+appPort, "HOST=127.0.0.1")
	if dataDir != "" {
		out = append(out, "DATA_DIR="+dataDir)
	}
	return out
}

// prepareDataLink wires ./data -> dataDir when a persistent volume is mounted.
// On first boot (empty volume), any seed files shipped inside ./data are copied
// into dataDir before replacing ./data with the symlink.
func prepareDataLink(workDir, dataDir string) error {
	if dataDir == "" {
		return nil
	}
	absDataDir, err := filepath.Abs(dataDir)
	if err != nil {
		return err
	}
	info, err := os.Stat(absDataDir)
	if err != nil {
		return fmt.Errorf("open persistent data directory: %w", err)
	}
	if !info.IsDir() {
		return errors.New("persistent data path is not a directory")
	}
	probe, err := os.CreateTemp(absDataDir, ".opensteer-write-check-")
	if err != nil {
		return fmt.Errorf("persistent data directory must be writable: %w", err)
	}
	closeErr := probe.Close()
	removeErr := os.Remove(probe.Name())
	if closeErr != nil || removeErr != nil {
		return errors.Join(closeErr, removeErr)
	}
	localData := filepath.Join(workDir, "data")
	if absLocal, absErr := filepath.Abs(localData); absErr == nil && absLocal == absDataDir {
		return nil
	}

	linfo, err := os.Lstat(localData)
	if err == nil {
		if linfo.Mode()&os.ModeSymlink != 0 {
			if target, readErr := os.Readlink(localData); readErr == nil && target == absDataDir {
				return nil
			}
			if removeErr := os.Remove(localData); removeErr != nil {
				return removeErr
			}
		} else if linfo.IsDir() {
			empty, emptyErr := isDirEmpty(absDataDir)
			if emptyErr != nil {
				return emptyErr
			}
			if empty {
				if copyErr := copyDirContents(localData, absDataDir); copyErr != nil {
					return copyErr
				}
			}
			if removeErr := os.RemoveAll(localData); removeErr != nil {
				return removeErr
			}
		} else {
			return errors.New("./data must be a directory when persistent data is enabled")
		}
	} else if !errors.Is(err, os.ErrNotExist) {
		return err
	}

	return os.Symlink(absDataDir, localData)
}

func isDirEmpty(dir string) (bool, error) {
	entries, err := os.ReadDir(dir)
	if err != nil {
		return false, err
	}
	for _, entry := range entries {
		// Ignore ext4 lost+found created on fresh Fly volumes.
		if entry.Name() == "lost+found" {
			continue
		}
		return false, nil
	}
	return true, nil
}

func copyDirContents(srcDir, dstDir string) error {
	return filepath.WalkDir(srcDir, func(path string, entry os.DirEntry, walkErr error) error {
		if walkErr != nil {
			return walkErr
		}
		rel, err := filepath.Rel(srcDir, path)
		if err != nil {
			return err
		}
		if rel == "." {
			return nil
		}
		target := filepath.Join(dstDir, rel)
		if entry.Type()&os.ModeSymlink != 0 {
			return nil
		}
		if entry.IsDir() {
			return os.MkdirAll(target, 0o755)
		}
		if !entry.Type().IsRegular() {
			return nil
		}
		info, err := entry.Info()
		if err != nil {
			return err
		}
		in, err := os.Open(path)
		if err != nil {
			return err
		}
		defer in.Close()
		out, err := os.OpenFile(target, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, info.Mode().Perm())
		if err != nil {
			return err
		}
		if _, err := io.Copy(out, in); err != nil {
			_ = out.Close()
			return err
		}
		return out.Close()
	})
}

func newLoopbackProxyHandler(appPort, edgeSecret string, startupWait time.Duration) http.Handler {
	upstreamURL := &url.URL{
		Scheme: "http",
		Host:   net.JoinHostPort("127.0.0.1", appPort),
	}
	dialer := &net.Dialer{
		Timeout:   5 * time.Second,
		KeepAlive: 30 * time.Second,
	}
	transport := &http.Transport{
		Proxy:                 nil,
		MaxIdleConns:          100,
		IdleConnTimeout:       90 * time.Second,
		ResponseHeaderTimeout: 0,
		DialContext: func(ctx context.Context, network, _ string) (net.Conn, error) {
			deadline := time.Now().Add(startupWait)
			ipv4Addr := net.JoinHostPort("127.0.0.1", appPort)
			ipv6Addr := net.JoinHostPort("::1", appPort)
			for {
				conn, err := dialer.DialContext(ctx, network, ipv4Addr)
				if err == nil {
					return conn, nil
				}
				conn6, err6 := dialer.DialContext(ctx, network, ipv6Addr)
				if err6 == nil {
					return conn6, nil
				}
				if time.Now().After(deadline) || ctx.Err() != nil {
					return nil, err
				}
				select {
				case <-ctx.Done():
					return nil, ctx.Err()
				case <-time.After(100 * time.Millisecond):
				}
			}
		},
	}

	proxy := &httputil.ReverseProxy{
		Rewrite: func(pr *httputil.ProxyRequest) {
			pr.SetURL(upstreamURL)
			pr.Out.Host = pr.In.Host
			pr.SetXForwarded()
			for key := range pr.Out.Header {
				if strings.HasPrefix(strings.ToLower(key), "x-opensteer-") {
					pr.Out.Header.Del(key)
				}
			}
		},
		ModifyResponse: func(res *http.Response) error {
			for key := range res.Header {
				if strings.HasPrefix(strings.ToLower(key), "fly-") {
					res.Header.Del(key)
				}
			}
			return nil
		},
		Transport:     transport,
		FlushInterval: -1,
		ErrorHandler: func(w http.ResponseWriter, _ *http.Request, _ error) {
			http.Error(w, "Bad Gateway", http.StatusBadGateway)
		},
	}

	expectedSecret := []byte(edgeSecret)
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		provided := r.Header.Get(edgeAuthHeader)
		if subtle.ConstantTimeCompare([]byte(provided), expectedSecret) != 1 {
			http.Error(w, "Forbidden", http.StatusForbidden)
			return
		}
		if r.Method == http.MethodGet && r.URL.Path == "/.well-known/opensteer-app-ready" {
			ctx, cancel := context.WithTimeout(r.Context(), time.Second)
			defer cancel()
			probe, _ := http.NewRequestWithContext(ctx, http.MethodGet, upstreamURL.String()+"/", nil)
			resp, err := transport.RoundTrip(probe)
			if err != nil {
				w.WriteHeader(http.StatusServiceUnavailable)
				return
			}
			resp.Body.Close()
			if resp.StatusCode < 200 || resp.StatusCode >= 400 {
				w.WriteHeader(http.StatusServiceUnavailable)
				return
			}
			w.WriteHeader(http.StatusNoContent)
			return
		}
		proxy.ServeHTTP(w, r)
	})
}

// A non-root image can have a read-only WORKDIR. Give its preview a writable
// directory with the same entry points, without copying the dependency tree.
func previewWorkspace(source, scratch, data string) (string, error) {
	work := filepath.Join(scratch, "app")
	if err := os.Mkdir(work, 0o700); err != nil {
		return "", err
	}
	entries, err := os.ReadDir(source)
	if err != nil {
		return "", err
	}
	for _, entry := range entries {
		path := filepath.Join(source, entry.Name())
		if entry.Name() == "data" {
			if entry.IsDir() {
				if err := copyDirContents(path, data); err != nil {
					return "", err
				}
			}
			continue
		}
		if err := os.Symlink(path, filepath.Join(work, entry.Name())); err != nil {
			return "", err
		}
	}
	return work, nil
}

// The builder invokes this inside a throwaway, network-disabled layer of the
// exact pushed image. Neither the app nor its check receives production settings.
func runPreview(start, check string, env []string) error {
	ctx, cancel := context.WithTimeout(context.Background(), 45*time.Second)
	defer cancel()
	scratch, err := os.MkdirTemp("", "preview-")
	if err != nil {
		return err
	}
	defer os.RemoveAll(scratch)
	data := filepath.Join(scratch, "data")
	if err := os.Mkdir(data, 0o700); err != nil {
		return err
	}
	cfg, err := parseConfig([]string{"/bin/sh", "-c", start}, map[string]string{
		"OPENSTEER_EDGE_SECRET": "private-build-preview",
		"OPENSTEER_PUBLIC_BIND": "127.0.0.1",
		"OPENSTEER_DATA_DIR":    data,
	})
	if err != nil {
		return err
	}
	if err := syscall.Access(cfg.workDir, 2 /* W_OK */); err != nil {
		cfg.workDir, err = previewWorkspace(cfg.workDir, scratch, data)
		if err != nil {
			return fmt.Errorf("prepare private workspace: %w", err)
		}
	}
	listening := make(chan string, 1)
	done := make(chan error, 1)
	go func() {
		defer close(done)
		done <- runProxy(ctx, cfg, env, func(addr string) { listening <- addr })
	}()
	var addr string
	select {
	case addr = <-listening:
	case err := <-done:
		return fmt.Errorf("preview could not start: %v", err)
	case <-ctx.Done():
		return ctx.Err()
	}
	defer func() { cancel(); <-done }()
	client := &http.Client{Timeout: 2 * time.Second}
	for {
		req, err := http.NewRequestWithContext(ctx, http.MethodGet, "http://"+addr+"/.well-known/opensteer-app-ready", nil)
		if err != nil {
			return err
		}
		req.Header.Set(edgeAuthHeader, cfg.edgeSecret)
		resp, err := client.Do(req)
		if err == nil {
			resp.Body.Close()
			if resp.StatusCode == http.StatusNoContent {
				break
			}
		}
		select {
		case <-ctx.Done():
			return fmt.Errorf("preview readiness: %w", ctx.Err())
		case err := <-done:
			return fmt.Errorf("preview server exited: %v", err)
		case <-time.After(100 * time.Millisecond):
		}
	}
	test := exec.CommandContext(ctx, "/bin/sh", "-c", check)
	test.Dir = cfg.workDir
	test.Env = buildChildEnv(env, cfg.appPort, cfg.dataDir)
	test.Stdout = os.Stdout
	test.Stderr = os.Stderr
	if err := test.Run(); err != nil {
		return fmt.Errorf("preview check: %w", err)
	}
	return nil
}

func runMain(args []string, parentEnv []string) error {
	if len(args) == 3 && args[0] == "--preview" {
		return runPreview(args[1], args[2], parentEnv)
	}
	cfg, err := parseConfig(args, envSliceToMap(parentEnv))
	if err != nil {
		return err
	}
	return runProxy(context.Background(), cfg, parentEnv, nil)
}

func runProxy(
	ctx context.Context,
	cfg proxyConfig,
	parentEnv []string,
	onListening func(addr string),
) error {
	if err := prepareDataLink(cfg.workDir, cfg.dataDir); err != nil {
		return fmt.Errorf("prepare ./data volume link: %w", err)
	}

	listenAddr := net.JoinHostPort(cfg.publicBind, cfg.publicPort)
	listener, err := net.Listen("tcp", listenAddr)
	if err != nil {
		return fmt.Errorf("listen on %s: %w", listenAddr, err)
	}
	defer listener.Close()

	cmd := exec.Command(cfg.command[0], cfg.command[1:]...)
	cmd.Dir = cfg.workDir
	cmd.Env = buildChildEnv(parentEnv, cfg.appPort, cfg.dataDir)
	cmd.Stdout = os.Stdout
	cmd.Stderr = os.Stderr
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}

	if err := cmd.Start(); err != nil {
		return fmt.Errorf("start app command: %w", err)
	}

	server := &http.Server{
		Handler:           newLoopbackProxyHandler(cfg.appPort, cfg.edgeSecret, cfg.startupWait),
		ReadHeaderTimeout: 30 * time.Second,
	}

	serverErrCh := make(chan error, 1)
	go func() {
		if serveErr := server.Serve(listener); serveErr != nil && !errors.Is(serveErr, http.ErrServerClosed) {
			serverErrCh <- serveErr
		}
		close(serverErrCh)
	}()

	if onListening != nil {
		onListening(listener.Addr().String())
	}

	childDoneCh := make(chan error, 1)
	go func() {
		childDoneCh <- cmd.Wait()
	}()

	sigCh := make(chan os.Signal, 2)
	signal.Notify(sigCh, syscall.SIGTERM, syscall.SIGINT)
	defer signal.Stop(sigCh)

	var exitErr error
	select {
	case <-ctx.Done():
		terminateChild(cmd, childDoneCh, cfg.shutdownTimeout)
	case <-sigCh:
		terminateChild(cmd, childDoneCh, cfg.shutdownTimeout)
	case serveErr := <-serverErrCh:
		exitErr = serveErr
		terminateChild(cmd, childDoneCh, cfg.shutdownTimeout)
	case childErr := <-childDoneCh:
		exitErr = childErr
	}

	shutdownCtx, cancel := context.WithTimeout(context.Background(), cfg.shutdownTimeout)
	defer cancel()
	_ = server.Shutdown(shutdownCtx)
	return exitErr
}

func terminateChild(cmd *exec.Cmd, doneCh <-chan error, timeout time.Duration) {
	if cmd.Process == nil {
		return
	}
	pgid := cmd.Process.Pid
	_ = syscall.Kill(-pgid, syscall.SIGTERM)
	select {
	case <-doneCh:
		return
	case <-time.After(timeout):
		_ = syscall.Kill(-pgid, syscall.SIGKILL)
		<-doneCh
	}
}
