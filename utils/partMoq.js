'use strict';

// MOQ is a suggested starting quantity, never a mandatory minimum. Keep the
// rule next to the Part Master API so every client receives one canonical
// default instead of each platform interpreting missing/invalid data itself.
function defaultQuantityFromMoq(value) {
  const parsed = Number(String(value ?? '').replace(/,/g, '').trim());
  return Number.isInteger(parsed) && parsed > 0 ? parsed : 1;
}

module.exports = { defaultQuantityFromMoq };
