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
var (
	logoOnce     sync.Once
	logoESCBytes []byte
)

// getLogoESCPOS returns the ESC/POS GS-v-0 raster bytes for the embedded logo.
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
func PrependLogo(data []byte, isNaira bool) []byte {
	logo := getLogoESCPOS()
	if len(logo) == 0 && !isNaira {
		return data
	}

	var buf []byte

	if isNaira {
		buf = append(buf, 0x1B, 0x26, 0x03, 0x24, 0x24, 12)
		buf = append(buf,
			// Col 1 — left stroke (all 24 rows on)
			0xFF, 0xFF, 0xFF,
			// Col 2 — left stroke (all 24 rows on)
			0xFF, 0xFF, 0xFF,
			// Col 3 — diagonal rows 1-4; strikethroughs rows 9-10 and 14-15
			0xF0, 0xC6, 0x00,
			// Col 4 — diagonal rows 5-8; strikethroughs rows 9-10 and 14-15
			0x0F, 0xC6, 0x00,
			// Col 5 — diagonal rows 9-15 (merges with both strikethroughs)
			0x00, 0xFE, 0x00,
			// Col 6 — diagonal rows 16-19; strikethroughs rows 9-10 and 14-15
			0x00, 0xC7, 0xE0,
			// Col 7 — diagonal rows 20-24; strikethroughs rows 9-10 and 14-15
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
	}

	if len(logo) > 0 {
		// ESC a 1 — center alignment
		buf = append(buf, 0x1B, 0x61, 0x01)
		// Logo bitmap
		buf = append(buf, logo...)
		// Single line feed after logo — let the receipt divider be the separator
		buf = append(buf, '\n')
		// ESC a 0 — left alignment (restore)
		buf = append(buf, 0x1B, 0x61, 0x00)
	}

	// Original receipt data
	buf = append(buf, data...)
	return buf
}

