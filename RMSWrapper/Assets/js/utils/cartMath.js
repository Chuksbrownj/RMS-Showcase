/**
 * frontend/js/utils/cartMath.js
 * Centralized cart calculations using integer (cents) math to prevent floating-point precision errors.
 *
 * Extra charges (delivery fees, packaging, custom surcharges) are ALWAYS post-tax and VAT-exempt.
 * They are added to the grand total AFTER VAT is computed on food/drink items only.
 *
 * extraCharges shape: [{ id, name, type: 'fixed'|'percent', amount }]
 *   - fixed:   amount is a flat currency value (e.g. 1500 = ₦1,500)
 *   - percent: amount is a percentage of the food subtotal (e.g. 10 = 10%)
 */

export function calculateCartTotals(cartItems, globalDiscount, taxRate, taxInclusive, extraCharges = []) {
  let subtotalCents = 0;
  let lineDiscountCents = 0;

  for (const c of cartItems) {
    const price = c.item?.sellingPrice || c.item?.price || c.price || 0;
    const qty = c.qty || c.quantity || 1;
    const priceCents = Math.round(price * 100);
    subtotalCents += priceCents * qty;

    if (c.discount) {
      lineDiscountCents += Math.round(c.discount * 100);
    }
  }

  let globalDiscountCents = 0;
  if (globalDiscount && globalDiscount.value > 0) {
    const remainingSubtotalCents = Math.max(0, subtotalCents - lineDiscountCents);
    if (globalDiscount.type === 'percent') {
      globalDiscountCents = Math.round(remainingSubtotalCents * (globalDiscount.value / 100));
    } else {
      const flatDiscountCents = Math.round(globalDiscount.value * 100);
      globalDiscountCents = Math.min(flatDiscountCents, remainingSubtotalCents);
    }
  }

  const totalDiscountCents = lineDiscountCents + globalDiscountCents;
  const taxableCents = Math.max(0, subtotalCents - totalDiscountCents);
  let taxCents = 0;

  if (!taxInclusive) {
    taxCents = Math.round(taxableCents * (taxRate / 100));
  }

  // Extra charges are post-tax and VAT-exempt — computed separately from food totals
  let extraChargesCents = 0;
  const extraChargesBreakdown = [];
  const charges = Array.isArray(extraCharges) ? extraCharges : [];
  for (const charge of charges) {
    if (!charge || !charge.name) continue;
    let chargeCents = 0;
    if (charge.type === 'percent' || charge.type === 'percentage') {
      // Percent-based charges apply to the food taxable subtotal
      chargeCents = Math.round(taxableCents * ((Number(charge.amount) || 0) / 100));
    } else {
      // Fixed flat amount
      chargeCents = Math.round((Number(charge.amount) || 0) * 100);
    }
    if (chargeCents > 0) {
      extraChargesCents += chargeCents;
      extraChargesBreakdown.push({ id: charge.id, name: charge.name, amount: chargeCents / 100 });
    }
  }

  // Grand total = food taxable subtotal + VAT + extra charges (no VAT on charges)
  const totalCents = taxableCents + taxCents + extraChargesCents;

  return {
    subtotal: subtotalCents / 100,
    discountAmount: totalDiscountCents / 100,
    taxableSubtotal: taxableCents / 100,
    tax: taxCents / 100,
    extraChargesTotal: extraChargesCents / 100,
    extraChargesBreakdown,
    total: totalCents / 100,
  };
}

// Expose globally for inline scripts or legacy code if needed
if (typeof window !== 'undefined') {
  window.calculateCartTotals = calculateCartTotals;
}
