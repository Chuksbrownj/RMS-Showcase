package printer

import (
	"testing"
)

// TestRouterNewRouterInitializes confirms the Router can be created with a nil DB (used in tests).
func TestRouterNewRouterInitializes(t *testing.T) {
	r := NewRouter(NewFormatter(), nil, nil)
	if r == nil {
		t.Fatal("expected a non-nil Router")
	}
}
