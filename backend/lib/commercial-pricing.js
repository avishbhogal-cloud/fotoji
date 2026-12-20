'use strict';

/** Apply an active promotion to a catalogue plan without mutating the stored record. */
function effectiveCommercialPlan(plan, now = Date.now()) {
  const result = { ...plan };
  const start = result.promotionStartAt ? new Date(result.promotionStartAt).getTime() : null;
  const end = result.promotionEndAt ? new Date(result.promotionEndAt).getTime() : null;
  const validWindow = (!start || now >= start) && (!end || now <= end);
  if (Number.isSafeInteger(result.promotionalPriceMinor)
      && result.promotionalPriceMinor >= 0 && validWindow) {
    result.priceMinor = result.promotionalPriceMinor;
  }
  return result;
}

module.exports = { effectiveCommercialPlan };
