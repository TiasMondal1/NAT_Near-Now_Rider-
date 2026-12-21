/**
 * Order wording shared by the delivery screen (ported from the shopkeeper's
 * components/orders/OrderItemRow.tsx). No React Native imports, so
 * scripts/check-forms.mjs can load it in plain Node.
 */

/**
 * "2 × 500 ml" when the unit is a pack size (starts with a digit), so a rider
 * at the pickup counter does not read "2 500 ml" as 2500 ml; "0.35 kg" and
 * "3 pcs" stay as they are, and a missing unit shows the number alone.
 */
export function quantityText(item: { quantity: number | string; unit?: string | null }): string {
  const unit = String(item.unit ?? "").trim();
  if (!unit) return String(item.quantity);
  return /^\d/.test(unit) ? `${item.quantity} \u00D7 ${unit}` : `${item.quantity} ${unit}`;
}
