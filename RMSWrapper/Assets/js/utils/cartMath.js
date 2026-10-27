/**
 * frontend/js/utils/cartMath.js
 * Centralized cart calculations using integer (cents) math to prevent floating-point precision errors.
 */

export function calculateCartTotals(cartItems, globalDiscount, taxRate, taxInclusive) {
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
  
  const totalCents = taxableCents + taxCents;

  return {
    subtotal: subtotalCents / 100,
    discountAmount: totalDiscountCents / 100,
    taxableSubtotal: taxableCents / 100,
    tax: taxCents / 100,
    total: totalCents / 100
  };
}

// Expose globally for inline scripts or legacy code if needed
if (typeof window !== 'undefined') {
  window.calculateCartTotals = calculateCartTotals;
}
