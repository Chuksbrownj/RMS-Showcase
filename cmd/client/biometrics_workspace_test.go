//go:build windows

package main

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"testing"
)

func TestFetchRemoteStaffTemplatesIncludesRestaurantStaffOnBarClient(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api/v1/biometrics/templates":
			// Simulate an older Main Station returning 404 for /templates so fallback runs.
			http.NotFound(w, r)
		case "/api/v1/auth/staff-roster":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"staff": []map[string]any{
					{"id": "emp_rest", "name": "Amara Restaurant", "workspace_id": "RESTAURANT", "fingerprintId": 1, "fingerprint_template": "QUFBQQ=="},
					{"id": "emp_bar", "name": "Tunde Bar", "workspace_id": "BAR_GRILL", "fingerprintId": 2, "fingerprint_template": "QkJCQg=="},
				},
			})
		case "/api/v1/staff":
			// Simulate workspace-scoped /staff response filtering out RESTAURANT staff.
			_ = json.NewEncoder(w).Encode(map[string]any{
				"staff": []map[string]any{
					{"id": "emp_bar", "name": "Tunde Bar", "workspace_id": "BAR_GRILL", "fingerprintId": 2, "fingerprint_template": "QkJCQg=="},
				},
			})
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	u, err := url.Parse(srv.URL)
	if err != nil {
		t.Fatalf("parse url: %v", err)
	}
	t.Setenv("APPDATA", t.TempDir())

	backend := &BackendConnection{activeURL: u, mode: "LAN"}
	req := httptest.NewRequest(http.MethodPost, "/api/v1/time/clock-in-biometric", nil)
	req.Header.Set("Authorization", "Bearer bar-operator-token")
	req.Header.Set("X-Workspace-ID", "BAR_GRILL")

	list, _, err := fetchRemoteStaffTemplates(backend, req)
	if err != nil {
		t.Fatalf("fetchRemoteStaffTemplates: %v", err)
	}
	var foundRestaurant bool
	for _, st := range list {
		if st.ID == "emp_rest" && st.FingerprintTemplate != "" {
			foundRestaurant = true
			break
		}
	}
	if !foundRestaurant {
		t.Fatalf("expected RESTAURANT staff template to be returned even when Bar operator token/header is present, got %+v", list)
	}
}

func TestClientZKIdentifyMatchingSkipsMalformedTemplates(t *testing.T) {
	_, err := clientZKIdentifyMatching("nonexistent.exe", []clientStaffTemplate{
		{ID: "bad_1", Name: "Broken", FingerprintID: 1, FingerprintTemplate: "!!!not-base64!!!"},
		{ID: "bad_2", Name: "Empty", FingerprintID: 2, FingerprintTemplate: "   "},
	}, nil)
	if err != errNoTemplatesEnrolled {
		t.Fatalf("expected errNoTemplatesEnrolled when only invalid templates exist, got %v", err)
	}
}
