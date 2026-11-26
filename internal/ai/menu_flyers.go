package ai

import (
	"encoding/base64"
	"fmt"
	"io"
	"mime"
	"mime/multipart"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/gofiber/fiber/v2"
	"github.com/officialmsc/rms/internal/database"
	"github.com/officialmsc/rms/internal/models"
)

const (
	MenuWorkspaceRestaurant = "RESTAURANT"
	MenuWorkspaceBarGrill   = "BAR_GRILL"
	maxMenuFlyerBytes       = 20 << 20 // 20 MB per flyer upload
)

var (
	menuRootMu     sync.RWMutex
	menuRootOnce   sync.Once
	menuRootCustom string
	menuRootCached string
	flyerSeq       atomic.Uint64
)

var safeFlyerStemRe = regexp.MustCompile(`[^a-zA-Z0-9._-]+`)

// MenuFlyerFile describes an uploaded menu flyer image stored on disk.
type MenuFlyerFile struct {
	Name      string `json:"name"`
	Workspace string `json:"workspace"`
	URL       string `json:"url"`
	MimeType  string `json:"mimetype"`
	Size      int64  `json:"size"`
	Modified  int64  `json:"modified"`
}

// MenuFlyerBundleItem includes compressed base64 image data for the WhatsApp bridge.
type MenuFlyerBundleItem struct {
	Name      string `json:"name"`
	Workspace string `json:"workspace"`
	URL       string `json:"url"`
	MimeType  string `json:"mimetype"`
	Base64    string `json:"base64"`
	Caption   string `json:"caption,omitempty"`
}

// SetMenuFlyersRoot overrides the menu flyer storage root (mainly for tests).
func SetMenuFlyersRoot(dir string) {
	menuRootMu.Lock()
	defer menuRootMu.Unlock()
	menuRootCustom = dir
}

// MenuFlyersRoot returns the absolute directory under which menu flyer images live.
func MenuFlyersRoot() string {
	menuRootMu.RLock()
	custom := menuRootCustom
	menuRootMu.RUnlock()
	if custom != "" {
		return custom
	}

	menuRootOnce.Do(func() {
		var exeDir string
		if exe, err := os.Executable(); err == nil {
			exeDir = filepath.Dir(exe)
		}
		wd, _ := os.Getwd()

		candidates := []string{}
		if exeDir != "" {
			candidates = append(candidates, filepath.Join(exeDir, "media", "menu"))
		}
		if wd != "" {
			candidates = append(candidates, filepath.Join(wd, "media", "menu"))
			candidates = append(candidates, filepath.Join(wd, "bin", "media", "menu"))
		}
		for _, c := range candidates {
			if info, err := os.Stat(c); err == nil && info.IsDir() {
				menuRootCached = c
				return
			}
		}
		if wd != "" {
			menuRootCached = filepath.Join(wd, "media", "menu")
		} else if exeDir != "" {
			menuRootCached = filepath.Join(exeDir, "media", "menu")
		} else {
			menuRootCached = filepath.Join("media", "menu")
		}
	})
	return menuRootCached
}

// NormalizeMenuFlyerWorkspace maps workspace labels into RESTAURANT or BAR_GRILL.
func NormalizeMenuFlyerWorkspace(raw string) string {
	s := strings.ToUpper(strings.TrimSpace(raw))
	switch s {
	case "BAR_GRILL", "BAR & GRILL", "BAR AND GRILL", "BAR-GRILL", "BAR", "GRILL", "LOUNGE":
		return MenuWorkspaceBarGrill
	default:
		return MenuWorkspaceRestaurant
	}
}

func workspaceFlyerDir(workspace string) string {
	ws := NormalizeMenuFlyerWorkspace(workspace)
	return filepath.Join(MenuFlyersRoot(), ws)
}

func isAllowedFlyerExt(ext string) (string, bool) {
	switch strings.ToLower(ext) {
	case ".jpg", ".jpeg":
		return "image/jpeg", true
	case ".png":
		return "image/png", true
	case ".webp":
		return "image/webp", true
	default:
		return "", false
	}
}

func sanitizeFlyerName(srcName string) (string, string, bool) {
	base := filepath.Base(strings.TrimSpace(srcName))
	ext := strings.ToLower(filepath.Ext(base))
	mimeType, ok := isAllowedFlyerExt(ext)
	if !ok {
		return "", "", false
	}
	stem := strings.TrimSuffix(base, filepath.Ext(base))
	stem = safeFlyerStemRe.ReplaceAllString(stem, "_")
	stem = strings.Trim(stem, "._-")
	if stem == "" {
		stem = "menu_flyer"
	}
	if len(stem) > 48 {
		stem = stem[:48]
	}
	seq := flyerSeq.Add(1)
	stored := fmt.Sprintf("%016d_%04d_%s%s", time.Now().UnixMilli(), seq, stem, ext)
	return stored, mimeType, true
}

// SaveMenuFlyer writes an uploaded menu flyer image into the workspace directory.
func SaveMenuFlyer(workspace, srcName string, size int64, src io.Reader) (*MenuFlyerFile, error) {
	if size > maxMenuFlyerBytes {
		return nil, fmt.Errorf("menu flyer exceeds %d MB limit", maxMenuFlyerBytes/(1<<20))
	}
	stored, mimeType, ok := sanitizeFlyerName(srcName)
	if !ok {
		return nil, fmt.Errorf("unsupported menu flyer format (allowed: .jpg, .jpeg, .png, .webp)")
	}
	ws := NormalizeMenuFlyerWorkspace(workspace)
	dir := workspaceFlyerDir(ws)
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return nil, err
	}

	destPath := filepath.Join(dir, stored)
	out, err := os.Create(destPath)
	if err != nil {
		return nil, err
	}
	written, copyErr := io.Copy(out, io.LimitReader(src, maxMenuFlyerBytes+1))
	closeErr := out.Close()
	if copyErr != nil {
		_ = os.Remove(destPath)
		return nil, copyErr
	}
	if closeErr != nil {
		_ = os.Remove(destPath)
		return nil, closeErr
	}
	if written > maxMenuFlyerBytes {
		_ = os.Remove(destPath)
		return nil, fmt.Errorf("menu flyer exceeds %d MB limit", maxMenuFlyerBytes/(1<<20))
	}

	info, _ := os.Stat(destPath)
	mod := time.Now().Unix()
	if info != nil {
		mod = info.ModTime().Unix()
	}
	return &MenuFlyerFile{
		Name:      stored,
		Workspace: ws,
		URL:       fmt.Sprintf("/media/menu/%s/%s", ws, stored),
		MimeType:  mimeType,
		Size:      written,
		Modified:  mod,
	}, nil
}

// ListMenuFlyers returns all stored menu flyer images for a workspace in upload order.
func ListMenuFlyers(workspace string) []MenuFlyerFile {
	ws := NormalizeMenuFlyerWorkspace(workspace)
	dir := workspaceFlyerDir(ws)
	entries, err := os.ReadDir(dir)
	if err != nil {
		return []MenuFlyerFile{}
	}
	files := make([]MenuFlyerFile, 0, len(entries))
	for _, entry := range entries {
		if entry.IsDir() {
			continue
		}
		name := entry.Name()
		mimeType, ok := isAllowedFlyerExt(filepath.Ext(name))
		if !ok {
			continue
		}
		info, err := entry.Info()
		if err != nil {
			continue
		}
		files = append(files, MenuFlyerFile{
			Name:      name,
			Workspace: ws,
			URL:       fmt.Sprintf("/media/menu/%s/%s", ws, name),
			MimeType:  mimeType,
			Size:      info.Size(),
			Modified:  info.ModTime().Unix(),
		})
	}
	sort.Slice(files, func(i, j int) bool {
		if files[i].Modified != files[j].Modified {
			return files[i].Modified < files[j].Modified
		}
		return files[i].Name < files[j].Name
	})
	return files
}

// DeleteMenuFlyer removes a single menu flyer safely inside the workspace root.
func DeleteMenuFlyer(workspace, name string) bool {
	ws := NormalizeMenuFlyerWorkspace(workspace)
	clean := filepath.Base(strings.TrimSpace(name))
	if clean == "" || clean == "." || clean == ".." {
		return false
	}
	target := filepath.Join(workspaceFlyerDir(ws), clean)
	if err := os.Remove(target); err != nil {
		return false
	}
	return true
}

// HasAnyMenuFlyers returns true if either Restaurant or Bar & Grill has at least one flyer uploaded.
func HasAnyMenuFlyers() bool {
	return len(ListMenuFlyers(MenuWorkspaceRestaurant)) > 0 || len(ListMenuFlyers(MenuWorkspaceBarGrill)) > 0
}

// AvailableMenuFlyerWorkspaces filters requested workspaces to those with uploaded flyers,
// falling back to all non-empty workspaces in RESTAURANT -> BAR_GRILL order.
func AvailableMenuFlyerWorkspaces(requested []string) []string {
	if len(requested) == 0 {
		requested = []string{MenuWorkspaceRestaurant, MenuWorkspaceBarGrill}
	}
	seen := map[string]bool{}
	out := make([]string, 0, 2)
	for _, raw := range requested {
		ws := NormalizeMenuFlyerWorkspace(raw)
		if seen[ws] {
			continue
		}
		seen[ws] = true
		if len(ListMenuFlyers(ws)) > 0 {
			out = append(out, ws)
		}
	}
	if len(out) > 0 {
		return out
	}
	for _, ws := range []string{MenuWorkspaceRestaurant, MenuWorkspaceBarGrill} {
		if len(ListMenuFlyers(ws)) > 0 {
			out = append(out, ws)
		}
	}
	return out
}

// LoadMenuFlyersBundle loads uploaded flyers for the requested workspaces, compressed for WhatsApp.
// Always preserves RESTAURANT before BAR_GRILL when both are present.
func LoadMenuFlyersBundle(workspaces []string, includeBase64 bool) []MenuFlyerBundleItem {
	orderedWS := AvailableMenuFlyerWorkspaces(workspaces)
	if len(orderedWS) == 0 {
		return []MenuFlyerBundleItem{}
	}
	items := make([]MenuFlyerBundleItem, 0, 6)
	for _, ws := range orderedWS {
		files := ListMenuFlyers(ws)
		label := "UJ Kitchen (Restaurant) Menu"
		if ws == MenuWorkspaceBarGrill {
			label = "UJ Bar & Grill Menu"
		}
		for idx, f := range files {
			item := MenuFlyerBundleItem{
				Name:      f.Name,
				Workspace: ws,
				URL:       f.URL,
				MimeType:  f.MimeType,
			}
			if idx == 0 {
				item.Caption = fmt.Sprintf("*%s*", label)
			}
			if includeBase64 {
				fullPath := filepath.Join(workspaceFlyerDir(ws), f.Name)
				raw, err := os.ReadFile(fullPath)
				if err != nil {
					continue
				}
				mimeType := f.MimeType
				if mimeType == "" {
					mimeType = http.DetectContentType(raw)
				}
				media := &models.AIMedia{
					MimeType: mimeType,
					Base64:   base64.StdEncoding.EncodeToString(raw),
					Filename: f.Name,
				}
				if compressed, changed := compressMediaForBridge(media); changed && compressed != nil {
					media = compressed
				}
				item.MimeType = media.MimeType
				item.Base64 = media.Base64
			}
			items = append(items, item)
		}
	}
	if len(items) > 0 {
		last := &items[len(items)-1]
		prompt := "Want it in text (listed out with prices instead)? Reply *full menu* anytime."
		if last.Caption != "" {
			last.Caption = last.Caption + "\n\n" + prompt
		} else {
			last.Caption = prompt
		}
	}
	return items
}

// IsFullMenuRequest detects when a customer explicitly asks for the full typed/text menu
// rather than just asking to see the menu (which should preview uploaded menu flyers first).
func IsFullMenuRequest(raw string) bool {
	lower := strings.ToLower(strings.TrimSpace(raw))
	if lower == "" {
		return false
	}
	fullKeywords := []string{
		"full menu",
		"full list",
		"entire menu",
		"complete menu",
		"text menu",
		"typed menu",
		"written menu",
		"send the text",
		"send text menu",
		"list everything",
		"all items",
		"type out the menu",
		"type the menu",
		"write the menu",
		"send everything",
		"menu in text",
		"menu with prices",
		"list it out",
		"listed out",
		"list out with prices",
		"list it with prices",
		"list with prices",
		"send with prices",
	}
	for _, kw := range fullKeywords {
		if strings.Contains(lower, kw) {
			return true
		}
	}
	return false
}

// HasCustomerReceivedMenuFlyer reports whether this conversation has already been sent
// a visual picture menu flyer (by caption, flyer marker, or menu image attachment).
func HasCustomerReceivedMenuFlyer(db database.DB, phone string) bool {
	if db == nil || db.RawDB() == nil {
		return false
	}
	norm := normalizeAIPhone(phone)
	if norm == "" {
		return false
	}

	var realPhone, jid string
	_ = db.RawDB().QueryRow(
		`SELECT COALESCE(real_phone, ''), COALESCE(jid, '') FROM ai_conversations WHERE phone = ? OR real_phone = ? OR jid = ? LIMIT 1`,
		norm, norm, norm,
	).Scan(&realPhone, &jid)

	lidPhone := ""
	if jid != "" {
		lidPhone = strings.Split(strings.Split(jid, "@")[0], ":")[0]
	}

	var cnt int
	err := db.RawDB().QueryRow(`
		SELECT COUNT(*)
		FROM ai_messages
		WHERE is_from_me = 1
		  AND COALESCE(deleted_for_everyone, 0) = 0
		  AND (phone = ? OR phone = ? OR phone = ? OR (phone != '' AND (phone = ? OR phone = ? OR phone = ?)))
		  AND (
			LOWER(COALESCE(text, '')) LIKE '%reply *full menu*%'
			OR LOWER(COALESCE(text, '')) LIKE '%reply "full menu"%'
			OR LOWER(COALESCE(text, '')) LIKE '%reply full menu%'
			OR LOWER(COALESCE(text, '')) LIKE '%[menu flyer]%'
			OR LOWER(COALESCE(text, '')) LIKE '%listed out with prices instead%'
			OR LOWER(COALESCE(text, '')) LIKE '%full typed menu with all items and prices%'
			OR (COALESCE(media_url, '') != '' AND (
				LOWER(COALESCE(text, '')) LIKE '%menu%'
				OR LOWER(COALESCE(media_url, '')) LIKE '%flyer%'
				OR LOWER(COALESCE(media_url, '')) LIKE '%menu%'
			))
		  )`,
		norm, "+"+norm, norm+"@s.whatsapp.net", realPhone, "+"+realPhone, lidPhone,
	).Scan(&cnt)
	return err == nil && cnt > 0
}

// ShouldSendMenuFlyerFirst reports whether the AI/bridge should deliver the picture
// menu flyer(s) on this turn before any typed menu text: either a general menu inquiry
// or a "send full menu" request from a customer who has not yet received the picture menu.
func ShouldSendMenuFlyerFirst(db database.DB, phone, rawText string) bool {
	if !HasAnyMenuFlyers() {
		return false
	}
	if IsMenuPreviewRequest(rawText) {
		return true
	}
	if IsFullMenuRequest(rawText) && !HasCustomerReceivedMenuFlyer(db, phone) {
		return true
	}
	return false
}

// IsMenuPreviewRequest detects when a customer asks to see the menu/price overview
// or wants to try something new (as opposed to requesting the typed full menu or ordering a named dish),
// so uploaded visual menu flyers are delivered first.
func IsMenuPreviewRequest(raw string) bool {
	lower := strings.ToLower(strings.TrimSpace(raw))
	if lower == "" || IsFullMenuRequest(lower) {
		return false
	}
	trimmed := strings.Trim(lower, ".!?, ")
	switch trimmed {
	case "new", "different", "new one", "not the usual", "no something new", "something new", "something else", "something different":
		return true
	}
	previewKeywords := []string{
		"menu", "price list", "pricelist", "food list", "drinks list", "bar list",
		"what do you have", "what you have", "what's available", "whats available",
		"what do u have", "wetin", "see what you sell", "what do you sell",
		"something new", "something else", "something different",
		"try something new", "try new", "different meal", "different food", "different dish",
		"new dish", "new meal", "other options", "change it up", "see what else",
		"what else do you have", "what else you have", "what else do u have", "what else is available",
	}
	for _, kw := range previewKeywords {
		if strings.Contains(lower, kw) {
			return true
		}
	}
	return false
}

// InferMenuFlyerWorkspaces determines which menu flyer workspace(s) fit the customer's question.
// Restaurant is always ordered before Bar & Grill when both apply.
func InferMenuFlyerWorkspaces(raw string) []string {
	lower := strings.ToLower(strings.TrimSpace(raw))
	mentionsBar := false
	for _, kw := range []string{"bar", "grill", "drink", "drinks", "beer", "cocktail", "wine", "alcohol", "whisky", "cognac", "vodka", "soda", "soft drink", "suya", "shisha"} {
		if strings.Contains(lower, kw) {
			mentionsBar = true
			break
		}
	}
	mentionsFood := false
	for _, kw := range []string{"restaurant", "kitchen", "food", "swallow", "rice", "soup", "stew", "eba", "pounded yam", "amala", "semo", "egusi", "eat", "meal"} {
		if strings.Contains(lower, kw) {
			mentionsFood = true
			break
		}
	}
	if mentionsBar && !mentionsFood {
		return AvailableMenuFlyerWorkspaces([]string{MenuWorkspaceBarGrill})
	}
	if mentionsFood && !mentionsBar {
		return AvailableMenuFlyerWorkspaces([]string{MenuWorkspaceRestaurant})
	}
	return AvailableMenuFlyerWorkspaces([]string{MenuWorkspaceRestaurant, MenuWorkspaceBarGrill})
}

// --- Fiber HTTP Handlers for Menu Flyers ---

// ListMenuFlyersHandler returns uploaded flyers grouped by workspace or filtered by ?workspace=.
func (h *AIHandler) ListMenuFlyersHandler(c *fiber.Ctx) error {
	if rawWS := strings.TrimSpace(c.Query("workspace")); rawWS != "" {
		ws := NormalizeMenuFlyerWorkspace(rawWS)
		files := ListMenuFlyers(ws)
		return c.JSON(fiber.Map{
			"workspace": ws,
			"files":     files,
			"count":     len(files),
		})
	}
	restFiles := ListMenuFlyers(MenuWorkspaceRestaurant)
	barFiles := ListMenuFlyers(MenuWorkspaceBarGrill)
	return c.JSON(fiber.Map{
		"RESTAURANT": restFiles,
		"BAR_GRILL":  barFiles,
		"total":      len(restFiles) + len(barFiles),
	})
}

// UploadMenuFlyersHandler accepts single or multiple flyer image uploads for a workspace.
func (h *AIHandler) UploadMenuFlyersHandler(c *fiber.Ctx) error {
	ws := NormalizeMenuFlyerWorkspace(c.FormValue("workspace", c.Query("workspace", MenuWorkspaceRestaurant)))
	form, err := c.MultipartForm()
	if err != nil {
		return c.Status(400).JSON(fiber.Map{"error": "multipart form with flyer image(s) is required"})
	}
	var headers []*multipart.FileHeader
	headers = append(headers, form.File["files"]...)
	headers = append(headers, form.File["file"]...)
	if len(headers) == 0 {
		// Accept any file field name so diverse clients work cleanly
		for _, fhList := range form.File {
			headers = append(headers, fhList...)
		}
	}
	if len(headers) == 0 {
		return c.Status(400).JSON(fiber.Map{"error": "no menu flyer files uploaded"})
	}

	uploaded := make([]MenuFlyerFile, 0, len(headers))
	errs := []string{}
	for _, fh := range headers {
		f, err := fh.Open()
		if err != nil {
			errs = append(errs, fmt.Sprintf("%s: %v", fh.Filename, err))
			continue
		}
		saved, saveErr := SaveMenuFlyer(ws, fh.Filename, fh.Size, f)
		_ = f.Close()
		if saveErr != nil {
			errs = append(errs, fmt.Sprintf("%s: %v", fh.Filename, saveErr))
			continue
		}
		uploaded = append(uploaded, *saved)
	}
	if len(uploaded) == 0 && len(errs) > 0 {
		return c.Status(400).JSON(fiber.Map{"error": strings.Join(errs, "; ")})
	}
	return c.JSON(fiber.Map{
		"status":    "ok",
		"workspace": ws,
		"uploaded":  uploaded,
		"files":     ListMenuFlyers(ws),
		"errors":    errs,
	})
}

// DeleteMenuFlyerHandler deletes an uploaded flyer image for a workspace.
func (h *AIHandler) DeleteMenuFlyerHandler(c *fiber.Ctx) error {
	ws := NormalizeMenuFlyerWorkspace(c.Query("workspace", MenuWorkspaceRestaurant))
	name := strings.TrimSpace(c.Params("name"))
	if name == "" {
		var body struct {
			Workspace string `json:"workspace"`
			Name      string `json:"name"`
		}
		_ = c.BodyParser(&body)
		if body.Workspace != "" {
			ws = NormalizeMenuFlyerWorkspace(body.Workspace)
		}
		name = strings.TrimSpace(body.Name)
	}
	if name == "" {
		return c.Status(400).JSON(fiber.Map{"error": "flyer filename required"})
	}
	if !DeleteMenuFlyer(ws, name) {
		return c.Status(404).JSON(fiber.Map{"error": "flyer not found"})
	}
	return c.JSON(fiber.Map{
		"status":    "ok",
		"workspace": ws,
		"files":     ListMenuFlyers(ws),
	})
}

// GetMenuFlyersBundleHandler returns compressed flyer base64 payloads for the WhatsApp bridge.
func (h *AIHandler) GetMenuFlyersBundleHandler(c *fiber.Ctx) error {
	var workspaces []string
	if rawWS := strings.TrimSpace(c.Query("workspaces")); rawWS != "" {
		for _, part := range strings.Split(rawWS, ",") {
			if strings.TrimSpace(part) != "" {
				workspaces = append(workspaces, NormalizeMenuFlyerWorkspace(part))
			}
		}
	} else if q := strings.TrimSpace(c.Query("query")); q != "" {
		workspaces = InferMenuFlyerWorkspaces(q)
	}
	includeB64 := c.Query("metaOnly") != "1"
	items := LoadMenuFlyersBundle(workspaces, includeB64)
	return c.JSON(fiber.Map{
		"count":  len(items),
		"flyers": items,
	})
}

func init() {
	_ = mime.AddExtensionType(".webp", "image/webp")
}
