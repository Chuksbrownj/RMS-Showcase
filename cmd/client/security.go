package main

import (
	"crypto/rand"
	"crypto/subtle"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"net/url"
	"os"
	"strconv"
	"strings"
	"sync/atomic"
)

const (
	clientTokenCookie = "rms_client_token"
	clientTokenHeader = "X-RMS-Client-Token"
)

// localAccess protects the loopback-only UI server and pole-display daemon.
// The token is generated once per client launch and is never written to disk
// or logs. It is delivered to the WebView as an HttpOnly, SameSite=Strict
// cookie, so ordinary same-origin requests and WebSocket handshakes carry it
// automatically without exposing it to the application JavaScript.
type localAccess struct {
	token string
	port  atomic.Int32
}

func newLocalAccessToken() (string, error) {
	buf := make([]byte, 32)
	if _, err := rand.Read(buf); err != nil {
		return "", err
	}
	return base64.RawURLEncoding.EncodeToString(buf), nil
}

func newLocalAccess(token string) *localAccess {
	return &localAccess{token: strings.TrimSpace(token)}
}

func (a *localAccess) setPort(port int) {
	if port > 0 {
		a.port.Store(int32(port))
	}
}

func (a *localAccess) Port() int {
	if a == nil {
		return 0
	}
	return int(a.port.Load())
}

func (a *localAccess) setCookie(w http.ResponseWriter) {
	if a == nil || a.token == "" {
		return
	}
	http.SetCookie(w, &http.Cookie{
		Name:     clientTokenCookie,
		Value:    a.token,
		Path:     "/",
		HttpOnly: true,
		SameSite: http.SameSiteStrictMode,
	})
}

func (a *localAccess) tokenFromRequest(r *http.Request) string {
	if r == nil {
		return ""
	}
	if v := strings.TrimSpace(r.Header.Get(clientTokenHeader)); v != "" {
		return v
	}
	if c, err := r.Cookie(clientTokenCookie); err == nil {
		return strings.TrimSpace(c.Value)
	}
	return ""
}

func (a *localAccess) authorized(r *http.Request) bool {
	return a.authorizedWithSite(r, false)
}

// authorizedDisplay is used by the pole-display daemon. The display is served
// from a different loopback port, so the browser classifies its requests as
// same-site rather than same-origin. It still requires the per-launch token.
func (a *localAccess) authorizedDisplay(r *http.Request) bool {
	return a.authorizedWithSite(r, true)
}

func (a *localAccess) authorizedWithSite(r *http.Request, allowSameSite bool) bool {
	if a == nil || a.token == "" || r == nil {
		return false
	}
	if !isLoopbackRemoteAddr(r.RemoteAddr) {
		return false
	}

	port := a.Port()
	if port <= 0 || !hostMatchesPort(r.Host, port) {
		return false
	}

	site := strings.ToLower(strings.TrimSpace(r.Header.Get("Sec-Fetch-Site")))
	if site != "" && site != "same-origin" && site != "none" {
		if !allowSameSite || site != "same-site" {
			return false
		}
	}

	if origin := strings.TrimSpace(r.Header.Get("Origin")); origin != "" {
		if allowSameSite {
			if !isLoopbackOrigin(origin) {
				return false
			}
		} else if !a.originAllowed(origin) {
			return false
		}
	}

	got := a.tokenFromRequest(r)
	if got == "" && allowSameSite {
		// Explicit support for a local diagnostic call. Normal browser traffic
		// uses the HttpOnly cookie.
		got = strings.TrimSpace(r.URL.Query().Get("token"))
	}
	return subtle.ConstantTimeCompare([]byte(got), []byte(a.token)) == 1
}

func (a *localAccess) originAllowed(origin string) bool {
	if a == nil {
		return false
	}
	port := a.Port()
	if port <= 0 {
		return false
	}
	u, err := url.Parse(strings.TrimSpace(origin))
	if err != nil || u.Scheme != "http" || u.User != nil || u.Host == "" {
		return false
	}
	return hostMatchesPort(u.Host, port)
}

func (a *localAccess) protectFunc(next http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if !a.authorized(r) {
			writeJSONError(w, http.StatusForbidden, "local access denied")
			return
		}
		next(w, r)
	}
}

func (a *localAccess) protectDisplay(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !a.authorizedDisplay(r) {
			writeJSONError(w, http.StatusForbidden, "local access denied")
			return
		}
		next.ServeHTTP(w, r)
	})
}

func securityHeaders(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("X-Content-Type-Options", "nosniff")
		w.Header().Set("Referrer-Policy", "no-referrer")
		w.Header().Set("X-Frame-Options", "DENY")
		next.ServeHTTP(w, r)
	})
}

func writeJSONError(w http.ResponseWriter, status int, message string) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(map[string]string{"error": message})
}

func hostMatchesPort(host string, port int) bool {
	if port <= 0 {
		return false
	}
	h, p, err := net.SplitHostPort(strings.TrimSpace(host))
	if err != nil {
		return false
	}
	if p != strconv.Itoa(port) {
		return false
	}
	h = strings.Trim(h, "[]")
	if strings.EqualFold(h, "localhost") || h == "::1" {
		return true
	}
	ip := net.ParseIP(h)
	return ip != nil && ip.IsLoopback()
}

func isLoopbackOrigin(origin string) bool {
	u, err := url.Parse(strings.TrimSpace(origin))
	if err != nil || u.Scheme != "http" || u.User != nil {
		return false
	}
	h := strings.Trim(u.Hostname(), "[]")
	if strings.EqualFold(h, "localhost") {
		return true
	}
	ip := net.ParseIP(h)
	return ip != nil && ip.IsLoopback()
}

func isLoopbackRemoteAddr(remoteAddr string) bool {
	host, _, err := net.SplitHostPort(strings.TrimSpace(remoteAddr))
	if err != nil {
		host = strings.TrimSpace(remoteAddr)
	}
	host = strings.Trim(host, "[]")
	if strings.EqualFold(host, "localhost") {
		return true
	}
	ip := net.ParseIP(host)
	return ip != nil && ip.IsLoopback()
}

// stripLocalAuthHeaders prevents the per-launch loopback token from being
// forwarded to the Main Station. Other cookies (for example a server-side
// session cookie) are preserved.
func stripLocalAuthHeaders(headers http.Header) {
	if headers == nil {
		return
	}
	headers.Del(clientTokenHeader)

	cookieLines := headers.Values("Cookie")
	if len(cookieLines) == 0 {
		return
	}

	var kept []string
	for _, line := range cookieLines {
		for _, part := range strings.Split(line, ";") {
			part = strings.TrimSpace(part)
			if part == "" {
				continue
			}
			name := part
			if i := strings.IndexByte(part, '='); i >= 0 {
				name = strings.TrimSpace(part[:i])
			}
			if strings.EqualFold(name, clientTokenCookie) {
				continue
			}
			kept = append(kept, part)
		}
	}

	headers.Del("Cookie")
	if len(kept) > 0 {
		headers.Set("Cookie", strings.Join(kept, "; "))
	}
}

func envBool(name string) bool {
	switch strings.ToLower(strings.TrimSpace(os.Getenv(name))) {
	case "1", "true", "yes", "on":
		return true
	default:
		return false
	}
}

func boolLabel(v bool) string {
	if v {
		return "true"
	}
	return "false"
}

func formatPort(port int) string {
	if port <= 0 {
		return "none"
	}
	return fmt.Sprintf("127.0.0.1:%d", port)
}
