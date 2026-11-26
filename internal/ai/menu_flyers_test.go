package ai

import (
	"bytes"
	"encoding/json"
	"image"
	"image/color"
	"image/png"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/gofiber/fiber/v2"
	"github.com/officialmsc/rms/internal/database"
	"github.com/officialmsc/rms/internal/models"
)

func makeTinyPNGBytes(t *testing.T) []byte {
	t.Helper()
	img := image.NewRGBA(image.Rect(0, 0, 16, 16))
	for y := 0; y < 16; y++ {
		for x := 0; x < 16; x++ {
			img.Set(x, y, color.RGBA{R: 255, G: 196, B: 0, A: 255})
		}
	}
	var buf bytes.Buffer
	if err := png.Encode(&buf, img); err != nil {
		t.Fatalf("encode png: %v", err)
	}
	return buf.Bytes()
}

func TestMenuFlyersWorkspaceIsolationAndBundleOrder(t *testing.T) {
	tmp := t.TempDir()
	SetMenuFlyersRoot(tmp)
	t.Cleanup(func() { SetMenuFlyersRoot("") })

	pngBytes := makeTinyPNGBytes(t)
	if _, err := SaveMenuFlyer("RESTAURANT", "rest_page1.png", int64(len(pngBytes)), bytes.NewReader(pngBytes)); err != nil {
		t.Fatalf("save restaurant flyer: %v", err)
	}
	if _, err := SaveMenuFlyer("BAR_GRILL", "bar_page1.png", int64(len(pngBytes)), bytes.NewReader(pngBytes)); err != nil {
		t.Fatalf("save bar flyer: %v", err)
	}

	restList := ListMenuFlyers(MenuWorkspaceRestaurant)
	barList := ListMenuFlyers(MenuWorkspaceBarGrill)
	if len(restList) != 1 || len(barList) != 1 {
		t.Fatalf("expected 1 flyer per workspace, got rest=%d bar=%d", len(restList), len(barList))
	}
	if !strings.HasPrefix(restList[0].URL, "/media/menu/RESTAURANT/") {
		t.Errorf("unexpected restaurant flyer URL: %s", restList[0].URL)
	}
	if !strings.HasPrefix(barList[0].URL, "/media/menu/BAR_GRILL/") {
		t.Errorf("unexpected bar flyer URL: %s", barList[0].URL)
	}

	// Combined bundle must preserve RESTAURANT before BAR_GRILL and append the "full menu" prompt.
	bundle := LoadMenuFlyersBundle(nil, true)
	if len(bundle) != 2 {
		t.Fatalf("expected 2 items in combined bundle, got %d", len(bundle))
	}
	if bundle[0].Workspace != MenuWorkspaceRestaurant || bundle[1].Workspace != MenuWorkspaceBarGrill {
		t.Fatalf("expected RESTAURANT first then BAR_GRILL, got %s -> %s", bundle[0].Workspace, bundle[1].Workspace)
	}
	if bundle[0].Base64 == "" || bundle[1].Base64 == "" {
		t.Errorf("expected base64 payload in flyer bundle")
	}
	if !strings.Contains(strings.ToLower(bundle[1].Caption), "full menu") || !strings.Contains(strings.ToLower(bundle[1].Caption), "text") {
		t.Errorf("expected last flyer caption to mention text and 'full menu', got %q", bundle[1].Caption)
	}
	if strings.Contains(strings.ToLower(bundle[0].Caption), "full menu") {
		t.Errorf("expected only the last flyer caption to carry the 'full menu' prompt, got first caption=%q", bundle[0].Caption)
	}

	// Bar-only inference should send BAR_GRILL only.
	barInferred := InferMenuFlyerWorkspaces("Send me drinks and cocktail menu")
	if len(barInferred) != 1 || barInferred[0] != MenuWorkspaceBarGrill {
		t.Errorf("expected BAR_GRILL only for drinks query, got %v", barInferred)
	}

	// Deletion must isolate cleanly by workspace and block path traversal.
	if DeleteMenuFlyer(MenuWorkspaceRestaurant, "../BAR_GRILL/"+barList[0].Name) {
		t.Errorf("path traversal delete must fail")
	}
	if !DeleteMenuFlyer(MenuWorkspaceRestaurant, restList[0].Name) {
		t.Errorf("expected restaurant flyer delete to succeed")
	}
	if len(ListMenuFlyers(MenuWorkspaceRestaurant)) != 0 || len(ListMenuFlyers(MenuWorkspaceBarGrill)) != 1 {
		t.Errorf("unexpected workspace state after delete")
	}
}

func TestMenuPreviewVsFullMenuDetection(t *testing.T) {
	cases := []struct {
		text        string
		wantPreview bool
		wantFull    bool
	}{
		{"Send me your menu please", true, false},
		{"What do you have today?", true, false},
		{"Full menu please", false, true},
		{"Can I get the full list with prices?", false, true},
		{"Text menu", false, true},
		{"Do you have egusi soup and 2 eba?", false, false},
		{"I want something new", true, false},
		{"Can I try something new today?", true, false},
		{"something else please", true, false},
		{"New", true, false},
		{"new order for 2 jollof", false, false},
	}
	for _, tc := range cases {
		if got := IsMenuPreviewRequest(tc.text); got != tc.wantPreview {
			t.Errorf("IsMenuPreviewRequest(%q) = %v, want %v", tc.text, got, tc.wantPreview)
		}
		if got := IsFullMenuRequest(tc.text); got != tc.wantFull {
			t.Errorf("IsFullMenuRequest(%q) = %v, want %v", tc.text, got, tc.wantFull)
		}
	}
}

func TestSomethingNewAlwaysSendsPictureMenuEvenAfterPriorFlyer(t *testing.T) {
	tmp := t.TempDir()
	SetMenuFlyersRoot(tmp)
	t.Cleanup(func() { SetMenuFlyersRoot("") })
	pngBytes := makeTinyPNGBytes(t)
	if _, err := SaveMenuFlyer("RESTAURANT", "flyer.png", int64(len(pngBytes)), bytes.NewReader(pngBytes)); err != nil {
		t.Fatalf("save flyer: %v", err)
	}

	aiTestDBCounter++
	dsn := "file:ai_something_new_" + t.Name() + "?mode=memory&cache=shared"
	db, err := database.Open(dsn, "")
	if err != nil {
		t.Fatalf("open db: %v", err)
	}
	defer db.Close()

	const phone = "2348088776655"
	if _, err := db.RawDB().Exec(`INSERT INTO ai_conversations (phone, handling_state) VALUES (?, 'AI_HANDLING')`, phone); err != nil {
		t.Fatalf("seed convo: %v", err)
	}
	if _, err := db.RawDB().Exec(`INSERT INTO ai_messages (id, phone, is_from_me, text, timestamp) VALUES ('prev_flyer', ?, 1, 'Reply *full menu* anytime', 1700000000)`, phone); err != nil {
		t.Fatalf("seed prior flyer msg: %v", err)
	}
	if !HasCustomerReceivedMenuFlyer(db, phone) {
		t.Fatalf("precondition failed: customer should already be marked as having received a flyer")
	}

	for _, prompt := range []string{"I want something new", "something different today", "No, something new"} {
		if !ShouldSendMenuFlyerFirst(db, phone, prompt) {
			t.Errorf("ShouldSendMenuFlyerFirst(%q) = false, want true even when guest saw flyers earlier", prompt)
		}
	}
}

func TestMessageActionsReactStarPinEditDeleteAndIncomingFlyerPlan(t *testing.T) {
	tmp := t.TempDir()
	SetMenuFlyersRoot(tmp)
	t.Cleanup(func() { SetMenuFlyersRoot("") })
	pngBytes := makeTinyPNGBytes(t)
	if _, err := SaveMenuFlyer("RESTAURANT", "flyer.png", int64(len(pngBytes)), bytes.NewReader(pngBytes)); err != nil {
		t.Fatalf("save flyer: %v", err)
	}

	// Stub bridge server for DeleteMessage(everyone), React, Edit.
	var lastBridgePath string
	stubBridge := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		lastBridgePath = r.URL.Path
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"ok":true,"messageId":"msg_stub_1"}`))
	}))
	defer stubBridge.Close()
	oldBridgeURL := bridgeBaseURL
	bridgeBaseURL = stubBridge.URL
	t.Cleanup(func() { bridgeBaseURL = oldBridgeURL })

	aiTestDBCounter++
	dsn := "file:ai_actions_" + t.Name() + "?mode=memory&cache=shared"
	db, err := database.Open(dsn, "")
	if err != nil {
		t.Fatalf("open db: %v", err)
	}
	h := NewAIHandler(db)

	app := fiber.New()
	app.Post("/ai/incoming", h.HandleIncomingMessage)
	app.Get("/ai/conversations/:phone/messages", h.GetMessages)
	app.Post("/ai/conversations/:phone/messages/:messageID/react", h.ReactMessage)
	app.Post("/ai/conversations/:phone/messages/:messageID/star", h.StarMessage)
	app.Post("/ai/conversations/:phone/messages/:messageID/pin", h.PinMessage)
	app.Post("/ai/conversations/:phone/messages/:messageID/edit", h.EditMessage)
	app.Delete("/ai/conversations/:phone/messages/:messageID", h.DeleteMessage)
	app.Post("/ai/message-event", h.HandleMessageEvent)

	const phone = "2348012345678"
	incBody, _ := json.Marshal(models.AIIncomingRequest{
		From:      phone + "@s.whatsapp.net",
		Name:      "Ada",
		Text:      "Send your menu please",
		MessageID: "cust_msg_1",
		Timestamp: 1700000100,
		QuotedID:  "prev_msg_0",
		QuotedText: "Welcome!",
		QuotedSender: "You",
	})
	req := httptest.NewRequest("POST", "/ai/incoming", bytes.NewReader(incBody))
	req.Header.Set("Content-Type", "application/json")
	resp, err := app.Test(req, -1)
	if err != nil || resp.StatusCode != 200 {
		t.Fatalf("incoming failed: err=%v status=%v", err, resp)
	}
	var incOut map[string]interface{}
	_ = json.NewDecoder(resp.Body).Decode(&incOut)
	if incOut["menu_flyer_action"] != "send_preview" {
		t.Errorf("expected menu_flyer_action=send_preview, got %v", incOut["menu_flyer_action"])
	}

	// React, toggle off, star, pin
	reactReq := httptest.NewRequest("POST", "/ai/conversations/"+phone+"/messages/cust_msg_1/react", strings.NewReader(`{"emoji":"❤️"}`))
	reactReq.Header.Set("Content-Type", "application/json")
	rResp, _ := app.Test(reactReq, -1)
	if rResp.StatusCode != 200 {
		t.Fatalf("react status=%d", rResp.StatusCode)
	}
	starReq := httptest.NewRequest("POST", "/ai/conversations/"+phone+"/messages/cust_msg_1/star", nil)
	sResp, _ := app.Test(starReq, -1)
	if sResp.StatusCode != 200 {
		t.Fatalf("star status=%d", sResp.StatusCode)
	}
	pinReq := httptest.NewRequest("POST", "/ai/conversations/"+phone+"/messages/cust_msg_1/pin", nil)
	pResp, _ := app.Test(pinReq, -1)
	if pResp.StatusCode != 200 {
		t.Fatalf("pin status=%d", pResp.StatusCode)
	}

	// Seed an outgoing message to test Edit and Delete for Everyone.
	_, err = db.RawDB().Exec(`
		INSERT INTO ai_messages (id, phone, is_from_me, text, timestamp, msg_key_json, source_role)
		VALUES ('out_msg_1', ?, 1, 'Original reply', 1700000200, '{"id":"out_msg_1","fromMe":true,"remoteJid":"2348012345678@s.whatsapp.net"}', 'staff')`, phone)
	if err != nil {
		t.Fatalf("seed out_msg_1: %v", err)
	}

	editReq := httptest.NewRequest("POST", "/ai/conversations/"+phone+"/messages/out_msg_1/edit", strings.NewReader(`{"text":"Edited reply"}`))
	editReq.Header.Set("Content-Type", "application/json")
	eResp, _ := app.Test(editReq, -1)
	if eResp.StatusCode != 200 {
		t.Fatalf("edit status=%d", eResp.StatusCode)
	}
	if !strings.HasSuffix(lastBridgePath, "/edit-message") {
		t.Errorf("expected bridge edit-message call, got %s", lastBridgePath)
	}

	delEveryoneReq := httptest.NewRequest("DELETE", "/ai/conversations/"+phone+"/messages/out_msg_1?scope=everyone", nil)
	dResp, _ := app.Test(delEveryoneReq, -1)
	if dResp.StatusCode != 200 {
		t.Fatalf("delete everyone status=%d", dResp.StatusCode)
	}
	if !strings.HasSuffix(lastBridgePath, "/delete-message") {
		t.Errorf("expected bridge delete-message call, got %s", lastBridgePath)
	}

	// Fetch messages and verify metadata persisted cleanly.
	getReq := httptest.NewRequest("GET", "/ai/conversations/"+phone+"/messages", nil)
	gResp, _ := app.Test(getReq, -1)
	if gResp.StatusCode != 200 {
		t.Fatalf("get messages status=%d", gResp.StatusCode)
	}
	var msgs []models.AIMessage
	_ = json.NewDecoder(gResp.Body).Decode(&msgs)
	if len(msgs) != 2 {
		t.Fatalf("expected 2 messages, got %d", len(msgs))
	}
	if !msgs[0].IsStarred || !msgs[0].IsPinned || !strings.Contains(msgs[0].ReactionsJSON, "❤️") || msgs[0].QuotedID != "prev_msg_0" {
		t.Errorf("unexpected customer message metadata: %+v", msgs[0])
	}
	if !msgs[1].DeletedForEveryone || !msgs[1].IsEdited || !strings.Contains(msgs[1].Text, "deleted this message") {
		t.Errorf("unexpected edited/deleted outgoing message state: %+v", msgs[1])
	}
}

func TestFullMenuSendsPictureMenuFirstUntilDelivered(t *testing.T) {
	tmp := t.TempDir()
	SetMenuFlyersRoot(tmp)
	t.Cleanup(func() { SetMenuFlyersRoot("") })
	pngBytes := makeTinyPNGBytes(t)
	if _, err := SaveMenuFlyer("RESTAURANT", "flyer_main.png", int64(len(pngBytes)), bytes.NewReader(pngBytes)); err != nil {
		t.Fatalf("save flyer: %v", err)
	}

	aiTestDBCounter++
	dsn := "file:ai_flyer_first_" + t.Name() + "?mode=memory&cache=shared"
	db, err := database.Open(dsn, "")
	if err != nil {
		t.Fatalf("open db: %v", err)
	}
	defer db.Close()

	h := NewAIHandler(db)
	app := fiber.New()
	app.Post("/ai/incoming", h.HandleIncomingMessage)
	app.Post("/ai/outgoing", h.RecordOutgoing)

	const phone = "2348099887766"

	// 1. Customer asks "send full menu" BEFORE having received any picture menu.
	inc1, _ := json.Marshal(models.AIIncomingRequest{
		From:      phone + "@s.whatsapp.net",
		Name:      "Chuks",
		Text:      "send full menu",
		MessageID: "cust_full_1",
		Timestamp: 1700001000,
	})
	req1 := httptest.NewRequest("POST", "/ai/incoming", bytes.NewReader(inc1))
	req1.Header.Set("Content-Type", "application/json")
	resp1, err := app.Test(req1, -1)
	if err != nil || resp1.StatusCode != 200 {
		t.Fatalf("first incoming failed: err=%v status=%v", err, resp1)
	}
	var out1 map[string]interface{}
	_ = json.NewDecoder(resp1.Body).Decode(&out1)
	if out1["menu_flyer_action"] != "send_preview" {
		t.Fatalf("expected picture menu sent first (menu_flyer_action=send_preview) when guest hasn't received flyers yet, got %v", out1["menu_flyer_action"])
	}
	aiCtx1, _ := out1["ai_context"].(string)
	if !strings.Contains(aiCtx1, "PICTURE MENU SENT FIRST") || !strings.Contains(aiCtx1, "listed out with prices instead") {
		t.Errorf("expected ai_context to instruct picture menu first and asking if customer wants it listed out with prices instead, got:\n%s", aiCtx1)
	}

	// 2. Simulate the WhatsApp bridge delivering the flyer and reporting it via /ai/outgoing.
	bundle := LoadMenuFlyersBundle([]string{"RESTAURANT"}, false)
	if len(bundle) == 0 || !strings.Contains(strings.ToLower(bundle[0].Caption), "listed out with prices instead") {
		t.Fatalf("expected flyer bundle caption to ask if customer wants it listed out with prices instead, got %+v", bundle)
	}
	outFlyerBody, _ := json.Marshal(models.AIOutgoingRequest{
		To:        phone + "@s.whatsapp.net",
		Text:      bundle[0].Caption,
		MessageID: "out_flyer_1",
		Source:    "ai",
		Timestamp: 1700001005,
	})
	outReq := httptest.NewRequest("POST", "/ai/outgoing", bytes.NewReader(outFlyerBody))
	outReq.Header.Set("Content-Type", "application/json")
	outResp, err := app.Test(outReq, -1)
	if err != nil || outResp.StatusCode != 200 {
		t.Fatalf("record outgoing flyer failed: err=%v status=%v", err, outResp)
	}

	// 3. Now customer asks "send full menu" (or "yes, list it out with prices") AFTER receiving the picture menu.
	inc2, _ := json.Marshal(models.AIIncomingRequest{
		From:      phone + "@s.whatsapp.net",
		Name:      "Chuks",
		Text:      "send full menu",
		MessageID: "cust_full_2",
		Timestamp: 1700001010,
	})
	req2 := httptest.NewRequest("POST", "/ai/incoming", bytes.NewReader(inc2))
	req2.Header.Set("Content-Type", "application/json")
	resp2, err := app.Test(req2, -1)
	if err != nil || resp2.StatusCode != 200 {
		t.Fatalf("second incoming failed: err=%v status=%v", err, resp2)
	}
	var out2 map[string]interface{}
	_ = json.NewDecoder(resp2.Body).Decode(&out2)
	if out2["menu_flyer_action"] != nil && out2["menu_flyer_action"] != "" {
		t.Errorf("expected no second picture flyer preview after flyer was already delivered, got menu_flyer_action=%v", out2["menu_flyer_action"])
	}
	aiCtx2, _ := out2["ai_context"].(string)
	if strings.Contains(aiCtx2, "PICTURE MENU SENT FIRST") || !strings.Contains(aiCtx2, "FULL MENU REQUEST CONFIRMED") {
		t.Errorf("expected second request to confirm full typed menu with prices, got:\n%s", aiCtx2)
	}
}

