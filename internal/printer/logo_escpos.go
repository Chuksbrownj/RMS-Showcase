package printer

import (
	"bytes"
	"image"
	_ "image/jpeg"
	_ "image/png"
	"log"
	"sync"
)

// logoESCPOS holds the pre-computed ESC/POS raster bytes for the logo.
// It is initialised once on first use via sync.Once.
var (
	logoOnce     sync.Once
	logoESCBytes []byte
)

// getLogoESCPOS returns the ESC/POS GS-v-0 raster bytes for the embedded logo.
// Width is clamped to 384 dots (48 bytes wide), which is the printable width of a
// 80 mm thermal roll. The image is converted to strict 1-bit monochrome using a
// 50 % luminance threshold (dark pixel → printed dot).
// Returns nil if the logo cannot be decoded.
func getLogoESCPOS() []byte {
	logoOnce.Do(func() {
		img, _, err := image.Decode(bytes.NewReader(logoBytes))
		if err != nil {
			log.Printf("[PRINTER] logo decode error: %v", err)
			return
		}

		bounds := img.Bounds()
		srcW := bounds.Max.X
		srcH := bounds.Max.Y

		// --- scale to fit 384 dots wide (48 bytes), preserve aspect ratio ---
		const maxDots = 384
		width := srcW
		height := srcH
		if width > maxDots {
			height = height * maxDots / width
			width = maxDots
		}
		// Minimum sanity guard
		if width <= 0 || height <= 0 {
			return
		}

		xBytes := (width + 7) / 8 // bytes per row (rounded up to 8 bits)

		// ESC/POS "GS v 0" command header
		// GS v 0 m xL xH yL yH <data>
		// m = 0 (normal size)
		buf := []byte{
			0x1D, 0x76, 0x30, 0x00,
			byte(xBytes % 256), byte(xBytes / 256),
			byte(height % 256), byte(height / 256),
		}

		scaleX := float64(srcW) / float64(width)
		scaleY := float64(srcH) / float64(height)

		for y := 0; y < height; y++ {
			for xByte := 0; xByte < xBytes; xByte++ {
				var b byte
				for bit := 0; bit < 8; bit++ {
					px := xByte*8 + bit
					if px >= width {
						break
					}
					// Map back to source pixel
					srcX := int(float64(px) * scaleX)
					srcY := int(float64(y) * scaleY)
					r, g, bl, _ := img.At(srcX, srcY).RGBA()
					// Luminance (0–65535); threshold at 50 %
					lum := (r*299 + g*587 + bl*114) / 1000
					if lum < 32767 { // dark → print dot
						b |= 1 << (7 - uint(bit))
					}
				}
				buf = append(buf, b)
			}
		}

		logoESCBytes = buf
		log.Printf("[PRINTER] Logo ESC/POS ready: %dx%d dots, %d bytes", width, height, len(buf))
	})
	return logoESCBytes
}

// PrependLogo inserts the logo ESC/POS bitmap (centered) before the given data.
// If the logo cannot be loaded it silently returns the original data unchanged.
func PrependLogo(data []byte) []byte {
	logo := getLogoESCPOS()
	if len(logo) == 0 {
		return data
	}

	var buf []byte

	// --- Custom Naira Symbol Initialization ---
	// ESC & 3 0x24 0x24 12 [36 bytes]
	// Defines character '$' (0x24) in Font A (12 cols × 24 dots).
	// 3 bytes per column, MSB = topmost dot of that column.
	//
	// Grid (9 active cols + 3 blank cols for micro-gap):
	//   Cols 1-2:  full left vertical bar  (N left stroke)
	//   Cols 3-7:  diagonal top-left→bottom-right + 2 strikethroughs
	//              Strikethrough 1 = rows 9-10  (all cols 1-9)
	//              Strikethrough 2 = rows 14-15 (all cols 1-9)
	//   Cols 8-9:  full right vertical bar (N right stroke)
	//   Cols 10-12: 0x00 — blank, bakes in the right-side micro-gap
	buf = append(buf, 0x1B, 0x26, 0x03, 0x24, 0x24, 12)
	buf = append(buf,
		// Col 1 — left stroke (all 24 rows on)
		0xFF, 0xFF, 0xFF,
		// Col 2 — left stroke (all 24 rows on)
		0xFF, 0xFF, 0xFF,
		// Col 3 — diagonal rows 1-4; strikethroughs rows 9-10 and 14-15
		// B1(rows 1-8):  rows 1-4 → 0b11110000 = 0xF0
		// B2(rows 9-16): rows 9,10,14,15 → 0b11000110 = 0xC6
		// B3(rows 17-24): none
		0xF0, 0xC6, 0x00,
		// Col 4 — diagonal rows 5-8; strikethroughs rows 9-10 and 14-15
		// B1(rows 1-8):  rows 5-8 → 0b00001111 = 0x0F
		// B2(rows 9-16): rows 9,10,14,15 → 0xC6
		// B3(rows 17-24): none
		0x0F, 0xC6, 0x00,
		// Col 5 — diagonal rows 9-15 (merges with both strikethroughs)
		// B1(rows 1-8):  none
		// B2(rows 9-16): rows 9,10,11,12,13,14,15 → 0b11111110 = 0xFE
		// B3(rows 17-24): none
		0x00, 0xFE, 0x00,
		// Col 6 — diagonal rows 16-19; strikethroughs rows 9-10 and 14-15
		// B1(rows 1-8):  none
		// B2(rows 9-16): rows 9,10,14,15,16 → 0b11000111 = 0xC7
		// B3(rows 17-24): rows 17,18,19 → 0b11100000 = 0xE0
		0x00, 0xC7, 0xE0,
		// Col 7 — diagonal rows 20-24; strikethroughs rows 9-10 and 14-15
		// B1(rows 1-8):  none
		// B2(rows 9-16): rows 9,10,14,15 → 0xC6
		// B3(rows 17-24): rows 20,21,22,23,24 → 0b00011111 = 0x1F
		0x00, 0xC6, 0x1F,
		// Col 8 — right stroke (all 24 rows on)
		0xFF, 0xFF, 0xFF,
		// Col 9 — right stroke (all 24 rows on)
		0xFF, 0xFF, 0xFF,
		// Cols 10-12 — blank (built-in micro-gap to the right)
		0x00, 0x00, 0x00,
		0x00, 0x00, 0x00,
		0x00, 0x00, 0x00,
	)
	// Enable user-defined character set (ESC % 1)
	buf = append(buf, 0x1B, 0x25, 0x01)
	// ------------------------------------------

	// ESC a 1 — center alignment
	buf = append(buf, 0x1B, 0x61, 0x01)
	// Logo bitmap
	buf = append(buf, logo...)
	// Single line feed after logo — let the receipt divider be the separator
	buf = append(buf, '\n')
	// ESC a 0 — left alignment (restore)
	buf = append(buf, 0x1B, 0x61, 0x00)
	// Original receipt data
	buf = append(buf, data...)
	return buf
}

