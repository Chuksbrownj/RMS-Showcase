package main

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestLocalAccessRequiresTokenAndExactHost(t *testing.T) {
	access := newLocalAccess("launch-token")
	access.setPort(18180)

	req := httptest.NewRequest(http.MethodGet, "http://127.0.0.1:18180/client-api/status", nil)
	req.RemoteAddr = "127.0.0.1:54321"
	req.AddCookie(&http.Cookie{Name: clientTokenCookie, Value: "launch-token"})
	if !access.authorized(req) {
		t.Fatal("expected same-origin request with valid cookie to be authorized")
	}

	req.Header.Set("Origin", "http://127.0.0.1:18180")
	if !access.authorized(req) {
		t.Fatal("expected same-origin Origin to be authorized")
	}

	req.Header.Set("Origin", "http://127.0.0.1:9999")
	if access.authorized(req) {
		t.Fatal("expected a different loopback port origin to be rejected")
	}

	req.Header.Del("Origin")
	req.Host = "evil.example:18180"
	if access.authorized(req) {
		t.Fatal("expected a non-loopback Host header to be rejected")
	}
}

func TestLocalAccessRejectsWrongToken(t *testing.T) {
	access := newLocalAccess("launch-token")
	access.setPort(18180)

	req := httptest.NewRequest(http.MethodGet, "http://127.0.0.1:18180/client-api/status", nil)
	req.RemoteAddr = "127.0.0.1:54321"
	req.AddCookie(&http.Cookie{Name: clientTokenCookie, Value: "wrong"})
	if access.authorized(req) {
		t.Fatal("expected invalid cookie to be rejected")
	}
}

func TestDisplayAccessAllowsSameSiteLoopback(t *testing.T) {
	access := newLocalAccess("launch-token")
	access.setPort(18181)

	req := httptest.NewRequest(http.MethodGet, "http://127.0.0.1:18181/display?price=10.00", nil)
	req.RemoteAddr = "127.0.0.1:54321"
	req.AddCookie(&http.Cookie{Name: clientTokenCookie, Value: "launch-token"})
	req.Header.Set("Origin", "http://127.0.0.1:18180")
	req.Header.Set("Sec-Fetch-Site", "same-site")
	if !access.authorizedDisplay(req) {
		t.Fatal("expected same-site loopback display request to be authorized")
	}

	req.Header.Set("Origin", "https://evil.example")
	if access.authorizedDisplay(req) {
		t.Fatal("expected non-loopback origin to be rejected")
	}
}

func TestStripLocalAuthHeadersPreservesOtherCookies(t *testing.T) {
	headers := http.Header{}
	headers.Set("X-RMS-Client-Token", "launch-token")
	headers.Set("Cookie", "rms_client_token=launch-token; rms_session=abc123; theme=dark")

	stripLocalAuthHeaders(headers)

	if got := headers.Get("X-RMS-Client-Token"); got != "" {
		t.Fatalf("local token header was not stripped: %q", got)
	}
	cookie := headers.Get("Cookie")
	if strings.Contains(cookie, clientTokenCookie) {
		t.Fatalf("local token cookie was not stripped: %q", cookie)
	}
	if !strings.Contains(cookie, "rms_session=abc123") || !strings.Contains(cookie, "theme=dark") {
		t.Fatalf("unrelated cookies were not preserved: %q", cookie)
	}
}
