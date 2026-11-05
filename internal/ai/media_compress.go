package ai

import (
	"bytes"
	"encoding/base64"
	"image"
	"image/color"
	_ "image/gif"
	"image/jpeg"
	_ "image/png"
	"math"
	"strings"

	"github.com/officialmsc/rms/internal/models"
)

// The WhatsApp bridge is the last hop for staff attachments. Older packaged
// bridges were built with Express's default JSON body limit (100 KB), so a
// perfectly ordinary 100.3 KB receipt screenshot was rejected with HTTP 413
// before it ever reached WhatsApp. Newer bridge builds raise the limit, but the
// POS cannot assume every installation has restarted onto one: an APK or an
// older sidecar may still be running the old limit, and a customer waiting for
// a receipt should not be told to try again with a smaller file.
//
// Compressing here, on the server, means the guarantee does not depend on which
// frontend (web, desktop wrapper, Android) is connected. 68 KB raw expands to
// roughly 91 KB in base64, leaving room for the JSON envelope under a 100 KB
// limit.
const (
	bridgeMediaTargetBytes  = 68 * 1024
	bridgeMediaMaxDimension = 1400
)

// compressMediaForBridge re-encodes an oversized image as a smaller JPEG.
//
// Only raster images are touched. PDFs, voice notes and documents are left
// alone: re-encoding them would corrupt the file, and the bridge has a larger
// limit for those on every build that supports media at all. GIF is skipped so
// an animated receipt is not flattened to a still frame.
func compressMediaForBridge(media *models.AIMedia) (*models.AIMedia, bool) {
	if media == nil || media.Base64 == "" {
		return media, false
	}
	mime := strings.ToLower(media.MimeType)
	if !strings.HasPrefix(mime, "image/") || strings.Contains(mime, "gif") {
		return media, false
	}

	raw, err := base64.StdEncoding.DecodeString(media.Base64)
	if err != nil || len(raw) <= bridgeMediaTargetBytes {
		return media, false
	}

	img, _, err := image.Decode(bytes.NewReader(raw))
	if err != nil {
		return media, false
	}

	bounds := img.Bounds()
	srcW, srcH := bounds.Dx(), bounds.Dy()
	if srcW <= 0 || srcH <= 0 {
		return media, false
	}

	scale := 1.0
	if srcW > bridgeMediaMaxDimension || srcH > bridgeMediaMaxDimension {
		longest := srcW
		if srcH > longest {
			longest = srcH
		}
		scale = float64(bridgeMediaMaxDimension) / float64(longest)
	}
	dstW := max(1, int(math.Round(float64(srcW)*scale)))
	dstH := max(1, int(math.Round(float64(srcH)*scale)))

	quality := 82
	for attempt := 0; attempt < 10; attempt++ {
		resized := resizeBilinear(img, dstW, dstH)
		var encoded bytes.Buffer
		if err := jpeg.Encode(&encoded, resized, &jpeg.Options{Quality: quality}); err != nil {
			return media, false
		}
		if encoded.Len() <= bridgeMediaTargetBytes {
			return &models.AIMedia{
				MimeType: "image/jpeg",
				Base64:   base64.StdEncoding.EncodeToString(encoded.Bytes()),
				Filename: jpegFilename(media.Filename),
				Duration: media.Duration,
			}, true
		}

		if quality > 52 {
			quality -= 8
			continue
		}
		dstW = max(1, int(math.Round(float64(dstW)*0.82)))
		dstH = max(1, int(math.Round(float64(dstH)*0.82)))
		if dstW < 640 && dstH < 640 {
			break
		}
	}

	return media, false
}

func jpegFilename(name string) string {
	name = strings.TrimSpace(name)
	if name == "" {
		return "attachment.jpg"
	}
	if i := strings.LastIndex(name, "."); i > 0 {
		name = name[:i]
	}
	return name + ".jpg"
}

// resizeBilinear scales an image and composites any transparency onto white.
//
// WhatsApp shows an image on a light background and a transparent PNG receipt
// would otherwise come out with black or noisy lettering after JPEG encoding.
// A simple bilinear filter is enough for screenshots and keeps the text edges
// readable without pulling in an external imaging dependency.
func resizeBilinear(src image.Image, dstW, dstH int) *image.RGBA {
	dst := image.NewRGBA(image.Rect(0, 0, dstW, dstH))
	b := src.Bounds()
	sw, sh := b.Dx(), b.Dy()
	if sw <= 0 || sh <= 0 {
		return dst
	}

	for y := 0; y < dstH; y++ {
		srcY := (float64(y)+0.5)*float64(sh)/float64(dstH) - 0.5
		y0 := int(math.Floor(srcY))
		fy := srcY - float64(y0)
		if y0 < 0 {
			y0 = 0
			fy = 0
		}
		y1 := min(y0+1, sh-1)
		for x := 0; x < dstW; x++ {
			srcX := (float64(x)+0.5)*float64(sw)/float64(dstW) - 0.5
			x0 := int(math.Floor(srcX))
			fx := srcX - float64(x0)
			if x0 < 0 {
				x0 = 0
				fx = 0
			}
			x1 := min(x0+1, sw-1)

			r00, g00, b00, a00 := pixelNRGBA(src, b.Min.X+x0, b.Min.Y+y0)
			r10, g10, b10, a10 := pixelNRGBA(src, b.Min.X+x1, b.Min.Y+y0)
			r01, g01, b01, a01 := pixelNRGBA(src, b.Min.X+x0, b.Min.Y+y1)
			r11, g11, b11, a11 := pixelNRGBA(src, b.Min.X+x1, b.Min.Y+y1)

			w00 := (1 - fx) * (1 - fy)
			w10 := fx * (1 - fy)
			w01 := (1 - fx) * fy
			w11 := fx * fy

			// Premultiply each sample by its alpha, blend over white, then
			// un-premultiply the result so JPEG sees the intended colour.
			var rr, gg, bb, aa float64
			for _, s := range []struct {
				r, g, b, a, w float64
			}{
				{float64(r00), float64(g00), float64(b00), float64(a00), w00},
				{float64(r10), float64(g10), float64(b10), float64(a10), w10},
				{float64(r01), float64(g01), float64(b01), float64(a01), w01},
				{float64(r11), float64(g11), float64(b11), float64(a11), w11},
			} {
				alpha := s.a / 255
				rr += s.r * alpha * s.w
				gg += s.g * alpha * s.w
				bb += s.b * alpha * s.w
				aa += s.a * s.w
			}
			alpha := aa / 255
			if alpha > 0 {
				rr = rr/alpha + 255*(1-alpha)
				gg = gg/alpha + 255*(1-alpha)
				bb = bb/alpha + 255*(1-alpha)
			} else {
				rr, gg, bb = 255, 255, 255
			}
			dst.SetRGBA(x, y, color.RGBA{
				R: clampByte(rr),
				G: clampByte(gg),
				B: clampByte(bb),
				A: 255,
			})
		}
	}
	return dst
}

func pixelNRGBA(src image.Image, x, y int) (r, g, b, a uint8) {
	c := color.NRGBAModel.Convert(src.At(x, y)).(color.NRGBA)
	return c.R, c.G, c.B, c.A
}

func clampByte(v float64) uint8 {
	if v <= 0 {
		return 0
	}
	if v >= 255 {
		return 255
	}
	return uint8(math.Round(v))
}
