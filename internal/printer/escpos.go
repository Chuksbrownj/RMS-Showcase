package printer

import (
	"bytes"
	"fmt"
	"strings"
	"time"

	"github.com/officialmsc/rms/internal/models"
)

var (
	escInit   = []byte{0x1B, 0x40}
	escBold   = []byte{0x1B, 0x45, 0x01}
	escUnbold = []byte{0x1B, 0x45, 0x00}
	escCenter = []byte{0x1B, 0x61, 0x01}
	escLeft   = []byte{0x1B, 0x61, 0x00}
	escCut    = []byte{0x1D, 0x56, 0x41, 0x00}
	lf        = []byte{0x0A}
	divider   = []byte("------------------------------------------------\n")
)

// safeSlice returns s truncated to at most n characters.
func safeSlice(s string, n int) string {
	if len(s) <= n {
		return s
	}
	return s[:n-3] + "..."
}

type Formatter struct{}

func NewFormatter() *Formatter {
	return &Formatter{}
}

func (f *Formatter) FormatSubTicket(ticket models.SubTicket) []byte {
	var buf bytes.Buffer

	// Resolve display name: prefer TableLabel, fall back to TableID
	tableDisplay := ticket.TableLabel
	if tableDisplay == "" && ticket.TableID != "" {
		tableDisplay = ticket.TableID
	}
	if tableDisplay == "" {
		tableDisplay = "N/A"
	}

	if strings.HasPrefix(strings.ToLower(tableDisplay), "walk-in") {
		tableDisplay = "Takeout"
	}

	workspaceName := "Restaurant"
	if ticket.OriginWorkspace == "BAR_GRILL" {
		workspaceName = "Bar & Grill"
	}

	buf.Write(escInit)
	buf.Write(escCenter)
	buf.Write(escBold)
	buf.WriteString(fmt.Sprintf("[ %s ]\n", workspaceName))
	buf.Write(escUnbold)
	// Canonical order number: same 6-char alphanumeric ID shown on POS, KDS,
	// Pending Bills, Transactions and the customer receipt.
	displayOrderID := strings.ToUpper(ticket.ParentOrderID)
	if len(displayOrderID) > 6 {
		displayOrderID = displayOrderID[:6]
	}
	buf.WriteString(fmt.Sprintf("Order #%s\n", displayOrderID))
	buf.WriteString(fmt.Sprintf("Table:  %s\n", tableDisplay))
	buf.WriteString(time.Now().Format("02 Jan 2006  15:04:05\n"))
	buf.Write(escLeft)
	buf.Write(divider)

	for _, item := range ticket.Items {
		line := fmt.Sprintf("%-42s x%-3d\n", safeSlice(item.Name, 42), item.Quantity)
		buf.WriteString(line)
		if item.Notes != "" {
			buf.WriteString(fmt.Sprintf("  * %s\n", item.Notes))
		}
	}

	buf.Write(divider)
	buf.WriteString(fmt.Sprintf("Status: %s\n", ticket.Status))
	buf.Write(lf)
	buf.Write(lf)
	buf.Write(escCut)

	// Append logo to the kitchen ticket (no Naira currency formatting required)
	return PrependLogo(buf.Bytes(), false)
}

