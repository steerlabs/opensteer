package main

import (
	"fmt"
	"net"
	"path/filepath"
	"runtime"
	"strings"
)

// hostTrust is what the helper checks before it relays anything: who started it, and who serves
// the desktop socket it is about to talk to.
type hostTrust struct {
	// caller refuses unless this helper was started by a supported Chromium-family browser.
	caller func() error
	// server refuses unless the process serving the desktop socket is the Opensteer app this
	// helper ships in.
	server func(conn net.Conn) error
}

// chromiumBrowser is a browser Opensteer registers its native messaging manifest for
// (`apps/desktop/src/chrome-native-host/manifest.ts`).
type chromiumBrowser struct {
	bundle string
	// team, when set, is the Apple team that must sign it; otherwise any Developer ID.
	team string
}

func (b chromiumBrowser) requirement() string {
	if b.team == "" {
		return "anchor apple generic"
	}
	return fmt.Sprintf(`anchor apple generic and certificate leaf[subject.OU] = "%s"`, b.team)
}

// Google's and Microsoft's teams are pinned; the others need a Developer ID signature, so an
// unsigned or ad hoc signed Chromium build is refused.
var chromiumBrowsers = []chromiumBrowser{
	{bundle: "Google Chrome.app", team: "EQHXZ8M8AV"},
	{bundle: "Google Chrome Beta.app", team: "EQHXZ8M8AV"},
	{bundle: "Google Chrome Canary.app", team: "EQHXZ8M8AV"},
	{bundle: "Google Chrome for Testing.app", team: "EQHXZ8M8AV"},
	{bundle: "Microsoft Edge.app", team: "UBF8T346G9"},
	{bundle: "Chromium.app"},
	{bundle: "Brave Browser.app"},
	{bundle: "Arc.app"},
	{bundle: "Vivaldi.app"},
	{bundle: "Helium.app"},
}

// browserOf is the supported browser whose bundle's main executable `path` is
// (`…/<Bundle>.app/Contents/MacOS/<executable>`), if any.
func browserOf(path string) (chromiumBrowser, bool) {
	cleaned := filepath.Clean(path)
	macOS := filepath.Dir(cleaned)
	contents := filepath.Dir(macOS)
	bundle := filepath.Dir(contents)
	if filepath.Base(macOS) != "MacOS" || filepath.Base(contents) != "Contents" {
		return chromiumBrowser{}, false
	}
	for _, browser := range chromiumBrowsers {
		if filepath.Base(bundle) == browser.bundle {
			return browser, true
		}
	}
	return chromiumBrowser{}, false
}

var linuxBrowserExecutables = map[string]struct{}{
	"chrome":                 {},
	"chrome-headless-shell":  {},
	"headless_shell":         {},
	"chromium":               {},
	"chromium-browser":       {},
	"google-chrome":          {},
	"google-chrome-stable":   {},
	"google-chrome-beta":     {},
	"google-chrome-unstable": {},
	"brave":                  {},
	"brave-browser":          {},
	"msedge":                 {},
	"microsoft-edge":         {},
	"vivaldi-bin":            {},
}

// linuxBrowserAllowed reports whether `path` is the executable of a supported Chromium-family
// browser on Linux.
func linuxBrowserAllowed(path string) bool {
	if path == "" || !filepath.IsAbs(path) {
		return false
	}
	_, ok := linuxBrowserExecutables[filepath.Base(filepath.Clean(path))]
	return ok
}

const packagedHelperDirectory = ".app/Contents/Resources/chrome-native-host/"

// A packaged host only talks to the main executable in its own installation.
// A Linux or Windows source build is tied to its checkout's Electron binary.
func serverExecutableAllowed(helper, server string) error {
	helper = filepath.ToSlash(filepath.Clean(helper))
	index := strings.Index(helper, packagedHelperDirectory)
	if index < 0 {
		if runtime.GOOS == "darwin" {
			return nil
		}
		return verifyDesktopExecutable(filepath.FromSlash(helper), server, runtime.GOOS)
	}
	app := helper[:index+len(".app")]
	want := app + "/Contents/MacOS/"
	got := filepath.ToSlash(filepath.Clean(server))
	if !strings.HasPrefix(got, want) || strings.Contains(got[len(want):], "/") || len(got) == len(want) {
		return fmt.Errorf("desktop socket is served by %s, not %s", server, app)
	}
	return nil
}

func verifyDesktopExecutable(helper, server, platform string) error {
	helperDir := filepath.Dir(helper)
	var expected string
	switch {
	case filepath.Base(helperDir) == "chrome-native-host" && filepath.Base(filepath.Dir(helperDir)) == "resources":
		name := "opensteer"
		if platform == "windows" {
			name = "Opensteer.exe"
		}
		expected = filepath.Join(filepath.Dir(filepath.Dir(helperDir)), name)
	case filepath.Base(filepath.Dir(helperDir)) == "generated-native":
		name := "electron"
		if platform == "windows" {
			name += ".exe"
		}
		electron := filepath.Join(filepath.Dir(filepath.Dir(helperDir)), "node_modules", "electron", "dist", name)
		resolved, err := filepath.EvalSymlinks(electron)
		if err != nil {
			return fmt.Errorf("resolve development Electron: %w", err)
		}
		expected = resolved
	default:
		return fmt.Errorf("unknown desktop helper location: %s", helper)
	}
	if server == expected || (platform == "windows" && strings.EqualFold(server, expected)) {
		return nil
	}
	return fmt.Errorf("unexpected desktop executable: %s", server)
}
