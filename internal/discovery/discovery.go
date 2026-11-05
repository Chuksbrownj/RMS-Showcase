package discovery

import (
	"encoding/json"
	"fmt"
	"log"
	"net"
	"net/url"
	"strings"
	"sync"
	"time"
)

const (
	DefaultDiscoveryPort = 8089
	DiscoveryMagic       = "RMS_DISCOVER"
	DiscoveryHeartbeat   = "RMS_BEACON"
)

// BeaconPayload represents the server information broadcasted over LAN.
//
// Clients should prefer LanURL, then PeerURL, then CloudflareURL. TunnelURL is
// kept as a legacy alias for CloudflareURL so older APK builds keep working.
type BeaconPayload struct {
	Service       string `json:"service"`
	Name          string `json:"name"`
	IP            string `json:"ip"`
	Port          int    `json:"port"`
	LanURL        string `json:"lan_url,omitempty"`
	PeerURL       string `json:"peer_url,omitempty"`
	CloudflareURL string `json:"cloudflare_url,omitempty"`
	TunnelURL     string `json:"tunnel_url,omitempty"`
	Version       string `json:"version,omitempty"`
	Timestamp     int64  `json:"timestamp"`
}

// Server handles UDP broadcast discovery for tablets and remote POS stations.
type Server struct {
	port          int
	serverPort    int
	stationName   string
	peerURL       string
	cloudflareURL string
	version       string
	stopChan      chan struct{}
	mu            sync.RWMutex
}

// NewServer creates a new discovery responder.
func NewServer(serverPort int, stationName string, version string) *Server {
	if stationName == "" {
		stationName = "Main Station"
	}
	return &Server{
		port:        DefaultDiscoveryPort,
		serverPort:  serverPort,
		stationName: stationName,
		version:     version,
		stopChan:    make(chan struct{}),
	}
}

// SetPeerURL updates the token-gated uj-peer proxy URL. It is LAN-only and is
// rewritten per request to the interface that can actually reach the caller.
func (s *Server) SetPeerURL(url string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.peerURL = url
}

// SetCloudflareURL updates the public Cloudflare Quick Tunnel URL.
func (s *Server) SetCloudflareURL(url string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.cloudflareURL = url
}

// SetTunnelURL is retained for older callers; the beacon now exposes the
// Cloudflare URL explicitly and keeps tunnel_url as a legacy alias.
func (s *Server) SetTunnelURL(url string) {
	s.SetCloudflareURL(url)
}

// SetVersion updates the UI/system version.
func (s *Server) SetVersion(version string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.version = version
}

// Start begins listening for discovery pings and broadcasting beacons.
func (s *Server) Start() error {
	addr, err := net.ResolveUDPAddr("udp4", fmt.Sprintf("0.0.0.0:%d", s.port))
	if err != nil {
		return fmt.Errorf("failed to resolve UDP discovery addr: %w", err)
	}

	conn, err := net.ListenUDP("udp4", addr)
	if err != nil {
		log.Printf("[DISCOVERY] Warning: UDP discovery listen on :%d failed: %v", s.port, err)
		return err
	}

	log.Printf("[DISCOVERY] LAN Auto-Discovery listening on UDP :%d", s.port)

	// Goroutine 1: Listen for discovery requests ("RMS_DISCOVER")
	go func() {
		defer conn.Close()
		buf := make([]byte, 2048)

		for {
			select {
			case <-s.stopChan:
				return
			default:
			}

			_ = conn.SetReadDeadline(time.Now().Add(2 * time.Second))
			n, remoteAddr, err := conn.ReadFromUDP(buf)
			if err != nil {
				if netErr, ok := err.(net.Error); ok && netErr.Timeout() {
					continue
				}
				continue
			}

			reqStr := strings.TrimSpace(string(buf[:n]))
			if strings.Contains(reqStr, DiscoveryMagic) || strings.Contains(reqStr, "RMS_PING") {
				// Build the LAN/peer links against the interface facing this
				// caller. A dual-homed host can otherwise advertise a virtual
				// adapter that the phone cannot route to.
				payload := s.buildPayload(s.localIPForRemote(remoteAddr))
				respBytes, err := json.Marshal(payload)
				if err == nil {
					_, _ = conn.WriteToUDP(respBytes, remoteAddr)
				}
			}
		}
	}()

	// Goroutine 2: Periodic heartbeat broadcast to 255.255.255.255
	go func() {
		ticker := time.NewTicker(4 * time.Second)
		defer ticker.Stop()

		bcastAddr, err := net.ResolveUDPAddr("udp4", fmt.Sprintf("255.255.255.255:%d", s.port))
		if err != nil {
			return
		}

		bcastConn, err := net.DialUDP("udp4", nil, bcastAddr)
		if err != nil {
			return
		}
		defer bcastConn.Close()

		for {
			select {
			case <-s.stopChan:
				return
			case <-ticker.C:
				payload := s.buildPayload("")
				if payload.IP != "127.0.0.1" && payload.IP != "" {
					respBytes, err := json.Marshal(payload)
					if err == nil {
						_, _ = bcastConn.Write(respBytes)
					}
				}
			}
		}
	}()

	return nil
}

// Stop cleanly terminates the discovery server.
func (s *Server) Stop() {
	select {
	case <-s.stopChan:
	default:
		close(s.stopChan)
	}
}

func (s *Server) buildPayload(lanIP string) BeaconPayload {
	s.mu.RLock()
	defer s.mu.RUnlock()

	if lanIP == "" {
		lanIP = GetLocalLANIP()
	}

	lanURL := ""
	if lanIP != "" && lanIP != "127.0.0.1" {
		lanURL = fmt.Sprintf("http://%s:%d", lanIP, s.serverPort)
	}

	// The peer proxy runs on this host, so retarget its access URL to the
	// interface that answered this request. The token stays in the query.
	peerURL := retargetURLHost(s.peerURL, lanIP)

	return BeaconPayload{
		Service:       "rms_station",
		Name:          s.stationName,
		IP:            lanIP,
		Port:          s.serverPort,
		LanURL:        lanURL,
		PeerURL:       peerURL,
		CloudflareURL: s.cloudflareURL,
		TunnelURL:     s.cloudflareURL,
		Version:       s.version,
		Timestamp:     time.Now().Unix(),
	}
}

// localIPForRemote asks the OS which local address it would use to reach the
// caller. UDP connect performs a route lookup without sending a packet.
func (s *Server) localIPForRemote(remote *net.UDPAddr) string {
	if remote == nil || remote.IP == nil {
		return ""
	}
	conn, err := net.DialUDP("udp4", nil, &net.UDPAddr{IP: remote.IP, Port: s.port})
	if err != nil {
		return ""
	}
	defer conn.Close()

	if local, ok := conn.LocalAddr().(*net.UDPAddr); ok && local.IP != nil && !local.IP.IsLoopback() {
		return local.IP.String()
	}
	return ""
}

// retargetURLHost replaces only the host of a URL, preserving its port, path
// and query string. Used to make the peer link reachable from the caller.
func retargetURLHost(raw, host string) string {
	if raw == "" || host == "" || host == "127.0.0.1" {
		return raw
	}
	u, err := url.Parse(raw)
	if err != nil || u.Host == "" {
		return raw
	}
	if port := u.Port(); port != "" {
		u.Host = net.JoinHostPort(host, port)
	} else {
		u.Host = host
	}
	return u.String()
}

// GetLocalLANIP returns the primary local network IPv4 address.
func GetLocalLANIP() string {
	conn, err := net.Dial("udp", "1.1.1.1:53")
	if err == nil {
		defer conn.Close()
		if addr, ok := conn.LocalAddr().(*net.UDPAddr); ok && addr.IP != nil {
			return addr.IP.String()
		}
	}

	addrs, err := net.InterfaceAddrs()
	if err != nil {
		return "127.0.0.1"
	}
	for _, a := range addrs {
		if ipnet, ok := a.(*net.IPNet); ok && !ipnet.IP.IsLoopback() && ipnet.IP.To4() != nil {
			return ipnet.IP.String()
		}
	}
	return "127.0.0.1"
}
