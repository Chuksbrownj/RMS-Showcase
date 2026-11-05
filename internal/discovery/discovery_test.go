package discovery

import "testing"

func TestBuildPayloadIncludesAllLinks(t *testing.T) {
	s := NewServer(8080, "Main", "")
	s.SetPeerURL("http://192.168.1.50:8083/?token=demo-token")
	s.SetCloudflareURL("https://example.trycloudflare.com")

	p := s.buildPayload("10.0.0.7")

	if p.LanURL != "http://10.0.0.7:8080" {
		t.Fatalf("LanURL = %q", p.LanURL)
	}
	if p.PeerURL != "http://10.0.0.7:8083/?token=demo-token" {
		t.Fatalf("PeerURL = %q", p.PeerURL)
	}
	if p.CloudflareURL != "https://example.trycloudflare.com" {
		t.Fatalf("CloudflareURL = %q", p.CloudflareURL)
	}
	if p.TunnelURL != p.CloudflareURL {
		t.Fatalf("legacy TunnelURL = %q, want %q", p.TunnelURL, p.CloudflareURL)
	}
	if p.IP != "10.0.0.7" || p.Port != 8080 {
		t.Fatalf("IP/Port = %q/%d", p.IP, p.Port)
	}
}

func TestBuildPayloadOmitsDeadLinks(t *testing.T) {
	s := NewServer(8080, "Main", "")

	p := s.buildPayload("127.0.0.1")

	if p.LanURL != "" || p.PeerURL != "" || p.CloudflareURL != "" {
		t.Fatalf("expected empty links, got lan=%q peer=%q cloudflare=%q", p.LanURL, p.PeerURL, p.CloudflareURL)
	}
}
