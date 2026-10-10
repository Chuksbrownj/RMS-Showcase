package models

type ZReport struct {
	ID               string                 `json:"id"`
	ReportNumber     int                    `json:"reportNumber"`
	Type             string                 `json:"type"`
	Title            string                 `json:"title"`
	OpenedAt         string                 `json:"openedAt"`
	ClosedAt         string                 `json:"closedAt"`
	CashierID        string                 `json:"cashierId"`
	CashierName      string                 `json:"cashierName"`
	ManagerID        string                 `json:"managerId"`
	ManagerName      string                 `json:"managerName"`
	OpeningFloat     float64                `json:"openingFloat"`
	GrossSales       float64                `json:"grossSales"`
	DiscountTotal    float64                `json:"discountTotal"`
	NetSales         float64                `json:"netSales"`
	TaxTotal         float64                `json:"taxTotal"`
	GrandTotal       float64                `json:"grandTotal"`
	PaymentBreakdown map[string]interface{} `json:"paymentBreakdown"`
	OrderCount       int                    `json:"orderCount"`
	NetMovements     float64                `json:"netMovements"`
	TotalTips        float64                `json:"totalTips"`
	CashTipTotal     float64                `json:"cashTipTotal"`
	CardTipTotal     float64                `json:"cardTipTotal"`
	ExpectedCash     float64                `json:"expectedCash"`
	ActualCash       float64                `json:"actualCash"`
	Variance         float64                `json:"variance"`
	VarianceStatus   string                 `json:"varianceStatus"`
	Denominations    map[string]interface{} `json:"denominations"`
	Note             string                 `json:"note"`
	WorkspaceID      string                 `json:"workspaceId"`
}
