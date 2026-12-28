// TRIAL ONLY. A stand-in for the tunnel provider, on one throwaway Mac: `edge` answers the few
// calls the account service makes and serves the names; `tunnel ... run --token-file F` takes the
// place of the tunnel program beside a Home, with the same arguments and the same /ready.
package main

import (
	"bufio"
	"context"
	"crypto/rand"
	"crypto/subtle"
	"crypto/tls"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"net/http/httputil"
	"net/url"
	"os"
	"os/signal"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"

	"github.com/hashicorp/yamux"
)

// edgeAddress is where a connector dials, set at build time.
var edgeAddress = ""

const protocol = "opensteer-standin"

type tunnel struct {
	ID        string            `json:"id"`
	Name      string            `json:"name"`
	Secret    string            `json:"secret"`
	DeletedAt *string           `json:"deleted_at"`
	Ingress   map[string]string `json:"ingress"`
}
type record struct {
	ID      string `json:"id"`
	Name    string `json:"name"`
	Type    string `json:"type"`
	Content string `json:"content"`
	Comment string `json:"comment"`
	Proxied bool   `json:"proxied"`
}
type route struct {
	ID      string `json:"id"`
	Pattern string `json:"pattern"`
}
type edge struct {
	mu       sync.Mutex
	file     string
	token    string
	Tunnels  map[string]*tunnel `json:"tunnels"`
	Records  map[string]*record `json:"records"`
	Routes   map[string]*route  `json:"routes"`
	sessions map[string][]*yamux.Session
}
type credential struct {
	A string `json:"a"`
	T string `json:"t"`
	S string `json:"s"`
}

func random(n int) []byte { b := make([]byte, n); _, _ = rand.Read(b); return b }
func uuid() string {
	b := random(16)
	b[6], b[8] = b[6]&0x0f|0x40, b[8]&0x3f|0x80
	h := hex.EncodeToString(b)
	return h[:8] + "-" + h[8:12] + "-" + h[12:16] + "-" + h[16:20] + "-" + h[20:]
}

func (e *edge) save() {
	data, _ := json.Marshal(e)
	if err := os.WriteFile(e.file+".next", data, 0o600); err == nil {
		_ = os.Rename(e.file+".next", e.file)
	}
}
func (e *edge) drop(id string) {
	for _, s := range e.sessions[id] {
		_ = s.Close()
	}
	delete(e.sessions, id)
}
func reply(w http.ResponseWriter, status int, result any) {
	w.Header().Set("content-type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(map[string]any{"success": status < 400, "errors": []any{}, "messages": []any{}, "result": result})
}
func view(t *tunnel) map[string]any {
	return map[string]any{"id": t.ID, "name": t.Name, "config_src": "cloudflare", "deleted_at": t.DeletedAt}
}

// api answers /accounts/<a>/cfd_tunnel..., /zones/<z>/dns_records... and /zones/<z>/workers/routes...
func (e *edge) api(w http.ResponseWriter, r *http.Request) {
	if subtle.ConstantTimeCompare([]byte(r.Header.Get("authorization")), []byte("Bearer "+e.token)) != 1 {
		reply(w, 403, nil)
		return
	}
	e.mu.Lock()
	defer e.mu.Unlock()
	part := strings.Split(strings.Trim(r.URL.Path, "/"), "/")
	body := map[string]any{}
	_ = json.NewDecoder(io.LimitReader(r.Body, 1<<20)).Decode(&body)
	text := func(k string) string { s, _ := body[k].(string); return s }
	log.Printf("api %s %s", r.Method, strings.Join(part[2:], "/"))
	defer e.save()
	switch {
	case len(part) >= 3 && part[2] == "cfd_tunnel":
		if len(part) == 3 && r.Method == "POST" {
			for _, t := range e.Tunnels {
				if t.Name == text("name") && t.DeletedAt == nil {
					reply(w, 409, nil)
					return
				}
			}
			t := &tunnel{ID: uuid(), Name: text("name"), Secret: base64.StdEncoding.EncodeToString(random(32)), Ingress: map[string]string{}}
			e.Tunnels[t.ID] = t
			reply(w, 200, view(t))
			return
		}
		if len(part) == 3 {
			found := []any{}
			for _, t := range e.Tunnels {
				if t.Name == r.URL.Query().Get("name") && t.DeletedAt == nil {
					found = append(found, view(t))
				}
			}
			reply(w, 200, found)
			return
		}
		t := e.Tunnels[part[3]]
		if t == nil {
			reply(w, 404, nil)
			return
		}
		what := ""
		if len(part) > 4 {
			what = part[4]
		}
		switch {
		case what == "" && r.Method == "GET":
			reply(w, 200, view(t))
		case what == "" && r.Method == "PATCH":
			t.Secret = text("tunnel_secret")
			reply(w, 200, view(t))
		case what == "" && r.Method == "DELETE":
			now := time.Now().UTC().Format(time.RFC3339)
			t.DeletedAt = &now
			e.drop(t.ID)
			reply(w, 200, view(t))
		case what == "connections" && r.Method == "DELETE":
			e.drop(t.ID)
			reply(w, 200, nil)
		case what == "token" && r.Method == "GET":
			c, _ := json.Marshal(credential{A: part[1], T: t.ID, S: t.Secret})
			reply(w, 200, base64.StdEncoding.EncodeToString(c))
		case what == "configurations" && r.Method == "PUT":
			var in struct {
				Config struct {
					Ingress []struct{ Hostname, Service string }
				}
			}
			raw, _ := json.Marshal(body)
			_ = json.Unmarshal(raw, &in)
			t.Ingress = map[string]string{}
			for _, i := range in.Config.Ingress {
				if i.Hostname != "" {
					t.Ingress[i.Hostname] = i.Service
				}
			}
			reply(w, 200, map[string]any{})
		default:
			reply(w, 405, nil)
		}
	case len(part) >= 3 && part[2] == "dns_records":
		if len(part) == 3 && r.Method == "GET" {
			found := []any{}
			for _, d := range e.Records {
				if d.Name == r.URL.Query().Get("name") {
					found = append(found, d)
				}
			}
			reply(w, 200, found)
			return
		}
		d := &record{ID: hex.EncodeToString(random(16)), Type: "CNAME"}
		if len(part) == 4 {
			if d = e.Records[part[3]]; d == nil {
				reply(w, 404, nil)
				return
			}
		}
		if r.Method == "DELETE" {
			delete(e.Records, d.ID)
		} else if r.Method != "GET" {
			d.Name, d.Content, d.Comment = text("name"), text("content"), text("comment")
			d.Proxied, _ = body["proxied"].(bool)
			e.Records[d.ID] = d
		}
		reply(w, 200, d)
	case len(part) >= 4 && part[2] == "workers" && part[3] == "routes":
		if len(part) == 5 {
			if e.Routes[part[4]] == nil {
				reply(w, 404, nil)
				return
			}
			delete(e.Routes, part[4])
			reply(w, 200, nil)
			return
		}
		if r.Method == "POST" {
			n := &route{ID: hex.EncodeToString(random(16)), Pattern: text("pattern")}
			e.Routes[n.ID] = n
			reply(w, 200, n)
			return
		}
		all := []any{}
		for _, n := range e.Routes {
			all = append(all, n)
		}
		reply(w, 200, all)
	default:
		reply(w, 404, nil)
	}
}

func (e *edge) connect(w http.ResponseWriter, r *http.Request) {
	var c credential
	raw, err := base64.StdEncoding.DecodeString(strings.TrimPrefix(r.Header.Get("authorization"), "Bearer "))
	if err != nil || json.Unmarshal(raw, &c) != nil {
		http.Error(w, "Provided Tunnel token is not valid", 400)
		return
	}
	e.mu.Lock()
	t := e.Tunnels[c.T]
	ok := t != nil && t.DeletedAt == nil && subtle.ConstantTimeCompare([]byte(t.Secret), []byte(c.S)) == 1
	e.mu.Unlock()
	if !ok {
		http.Error(w, "Unauthorized: Tunnel not found", 401)
		return
	}
	conn, buffered, err := http.NewResponseController(w).Hijack()
	if err != nil {
		http.Error(w, "no upgrade", 500)
		return
	}
	_ = conn.SetDeadline(time.Time{})
	_, _ = buffered.WriteString("HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: " + protocol + "\r\n\r\n")
	_ = buffered.Flush()
	s, err := yamux.Client(conn, quiet())
	if err != nil {
		_ = conn.Close()
		return
	}
	e.mu.Lock()
	e.sessions[c.T] = append(e.sessions[c.T], s)
	e.mu.Unlock()
	log.Printf("connector up %s", c.T[:8])
	<-s.CloseChan()
	e.mu.Lock()
	kept := e.sessions[c.T][:0:0]
	for _, other := range e.sessions[c.T] {
		if other != s {
			kept = append(kept, other)
		}
	}
	e.sessions[c.T] = kept
	e.mu.Unlock()
	log.Printf("connector gone %s", c.T[:8])
}

func quiet() *yamux.Config {
	c := yamux.DefaultConfig()
	c.LogOutput, c.KeepAliveInterval, c.MaxStreamWindowSize = io.Discard, 10*time.Second, 4<<20
	return c
}

var errNoTunnel = errors.New("no tunnel")

func (e *edge) target(host string) (string, bool) {
	e.mu.Lock()
	defer e.mu.Unlock()
	for _, d := range e.Records {
		if d.Name == host {
			return strings.TrimSuffix(d.Content, ".cfargotunnel.com"), true
		}
	}
	return "", false
}

func (e *edge) open(host string) (net.Conn, error) {
	id, known := e.target(host)
	if !known {
		return nil, errNoTunnel
	}
	e.mu.Lock()
	t := e.Tunnels[id]
	service := ""
	if t != nil {
		service = t.Ingress[host]
	}
	live := append([]*yamux.Session(nil), e.sessions[id]...)
	e.mu.Unlock()
	for i := len(live) - 1; i >= 0 && service != ""; i-- {
		if stream, err := live[i].Open(); err == nil {
			if _, err = io.WriteString(stream, service+"\n"); err == nil {
				return stream, nil
			}
			_ = stream.Close()
		}
	}
	return nil, errNoTunnel
}

func edgeMain() {
	e := &edge{file: os.Getenv("STATE"), token: os.Getenv("API_TOKEN"), sessions: map[string][]*yamux.Session{}}
	if data, err := os.ReadFile(e.file); err == nil {
		_ = json.Unmarshal(data, e)
	}
	if e.Tunnels == nil {
		e.Tunnels, e.Records, e.Routes = map[string]*tunnel{}, map[string]*record{}, map[string]*route{}
	}
	if len(e.token) < 24 || e.file == "" {
		log.Fatal("STATE and an API_TOKEN of 24 letters or more are needed")
	}
	type key struct{}
	proxy := &httputil.ReverseProxy{
		FlushInterval: -1,
		ErrorLog:      log.New(io.Discard, "", 0),
		Transport: &http.Transport{
			DisableKeepAlives:  true,
			DisableCompression: true,
			DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
				return e.open(ctx.Value(key{}).(string))
			},
		},
		Rewrite: func(p *httputil.ProxyRequest) {
			p.Out.URL.Scheme, p.Out.URL.Host, p.Out.Host = "http", "home", p.In.Host
			from := p.In.Header.Get("x-forwarded-for")
			from = strings.TrimSpace(from[strings.LastIndex(from, ",")+1:])
			p.Out.Header.Set("cf-connecting-ip", from)
			p.Out.Header.Set("x-forwarded-for", from)
			p.Out.Header.Set("x-forwarded-proto", "https")
			p.Out.Header.Set("cf-ray", hex.EncodeToString(random(8)))
		},
		ErrorHandler: func(w http.ResponseWriter, _ *http.Request, err error) {
			if errors.Is(err, errNoTunnel) {
				http.Error(w, "error code: 1033", 530)
				return
			}
			http.Error(w, "error code: 502", 502)
		},
	}
	// The account service's calls, apart from the names it serves.
	inner := http.NewServeMux()
	inner.HandleFunc("/", e.api)
	go func() { log.Fatal(http.ListenAndServe(os.Getenv("INNER"), inner)) }()
	log.Fatal(http.ListenAndServe(os.Getenv("OUTER"), http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.EqualFold(r.Header.Get("upgrade"), protocol) {
			e.connect(w, r)
			return
		}
		host, _, _ := strings.Cut(r.Host, ":")
		// The provider takes a body of 100 MB at most. So does this.
		if r.ContentLength > 100<<20 {
			http.Error(w, "error code: 413", 413)
			return
		}
		proxy.ServeHTTP(w, r.WithContext(context.WithValue(r.Context(), key{}, host)))
	})))
}

func dialEdge(ctx context.Context, token string) (net.Conn, int, string, error) {
	plain := strings.HasPrefix(edgeAddress, "http://")
	address := strings.TrimPrefix(edgeAddress, "http://")
	var conn net.Conn
	var err error
	d := &net.Dialer{Timeout: 10 * time.Second, KeepAlive: 15 * time.Second}
	if plain {
		conn, err = d.DialContext(ctx, "tcp", address)
	} else {
		conn, err = (&tls.Dialer{NetDialer: d, Config: &tls.Config{NextProtos: []string{"http/1.1"}}}).DialContext(ctx, "tcp", address)
	}
	if err != nil {
		return nil, 0, "", err
	}
	name, _, _ := net.SplitHostPort(address)
	_ = conn.SetDeadline(time.Now().Add(15 * time.Second))
	fmt.Fprintf(conn, "GET /connect HTTP/1.1\r\nHost: %s\r\nConnection: Upgrade\r\nUpgrade: %s\r\nAuthorization: Bearer %s\r\n\r\n", name, protocol, token)
	reader := bufio.NewReader(conn)
	response, err := http.ReadResponse(reader, nil)
	if err != nil {
		_ = conn.Close()
		return nil, 0, "", err
	}
	if response.StatusCode != 101 {
		words, _ := io.ReadAll(io.LimitReader(response.Body, 200))
		_ = conn.Close()
		return nil, response.StatusCode, strings.TrimSpace(string(words)), errors.New("refused")
	}
	_ = conn.SetDeadline(time.Time{})
	return &readFirst{Conn: conn, reader: reader}, 101, "", nil
}

type readFirst struct {
	net.Conn
	reader *bufio.Reader
}

func (c *readFirst) Read(p []byte) (int, error) { return c.reader.Read(p) }

func serve(stream net.Conn) {
	defer stream.Close()
	line := make([]byte, 0, 64)
	one := make([]byte, 1)
	for len(line) < 200 {
		if _, err := io.ReadFull(stream, one); err != nil {
			return
		}
		if one[0] == '\n' {
			break
		}
		line = append(line, one[0])
	}
	service, err := url.Parse(string(line))
	if err != nil || service.Scheme != "http" || (service.Hostname() != "127.0.0.1" && service.Hostname() != "localhost" && service.Hostname() != "::1") {
		return
	}
	local, err := net.DialTimeout("tcp", service.Host, 5*time.Second)
	if err != nil {
		return
	}
	defer local.Close()
	done := make(chan struct{}, 2)
	go func() { _, _ = io.Copy(local, stream); _ = local.(*net.TCPConn).CloseWrite(); done <- struct{}{} }()
	go func() { _, _ = io.Copy(stream, local); done <- struct{}{}; done <- struct{}{} }()
	<-done
	<-done
}

func connectorMain(args []string) {
	metrics, file := "", ""
	for i := 0; i+1 < len(args); i++ {
		switch args[i] {
		case "--metrics":
			metrics = args[i+1]
		case "--token-file":
			file = args[i+1]
		}
	}
	data, err := os.ReadFile(file)
	if err != nil {
		log.Fatal("Failed to read token file")
	}
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGTERM, syscall.SIGINT)
	defer stop()
	var up atomic.Bool
	go func() {
		_ = http.ListenAndServe(metrics, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.URL.Path != "/ready" {
				http.NotFound(w, r)
			} else if !up.Load() {
				w.WriteHeader(503)
			}
		}))
	}()
	wait := time.Second
	for ctx.Err() == nil {
		conn, status, words, err := dialEdge(ctx, strings.TrimSpace(string(data)))
		if status == 400 || status == 401 {
			log.Fatal(words)
		}
		if err == nil {
			s, _ := yamux.Server(conn, quiet())
			up.Store(true)
			wait = time.Second
			end := context.AfterFunc(ctx, func() { _ = s.Close() })
			for {
				stream, err := s.Accept()
				if err != nil {
					break
				}
				go serve(stream)
			}
			end()
			up.Store(false)
		} else {
			log.Printf("could not reach the edge: %v", err)
		}
		select {
		case <-ctx.Done():
		case <-time.After(wait):
		}
		wait = min(wait*2, 15*time.Second)
	}
}

func main() {
	if len(os.Args) > 1 && os.Args[1] == "edge" {
		edgeMain()
	} else if len(os.Args) > 1 && os.Args[1] == "tunnel" {
		connectorMain(os.Args[2:])
	} else {
		fmt.Println("cloudflared version 2026.10.0 (a stand-in)")
	}
}
