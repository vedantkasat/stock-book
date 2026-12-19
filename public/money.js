// Money helpers shared by the browser and the server (and the tests).
// All amounts are handled as whole paise (integers): ₹12.50 is 1250.
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.Money = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const MAX_PAISE = 100000000000; // ₹1,00,00,00,000 — far above any box price

  // Parse what a person types ("1250", "1,250.5", "₹ 99.99") into paise.
  // Returns null for anything that is not a valid non-negative amount with at
  // most two decimal places. Never uses floating-point arithmetic.
  function parseRupees(input) {
    if (typeof input === 'number') input = String(input);
    if (typeof input !== 'string') return null;
    const s = input.replace(/[₹,\s]/g, '').replace(/^Rs\.?/i, '');
    const m = /^(\d+)(?:\.(\d{0,2}))?$/.exec(s) || /^()\.(\d{1,2})$/.exec(s);
    if (!m) return null;
    const rupees = m[1] === '' ? 0 : Number(m[1]);
    const paise = Number((m[2] || '').padEnd(2, '0'));
    const total = rupees * 100 + paise;
    if (!Number.isSafeInteger(total) || total > MAX_PAISE) return null;
    return total;
  }

  // Group digits the Indian way: 12,34,567
  function groupIndian(digits) {
    if (digits.length <= 3) return digits;
    const last3 = digits.slice(-3);
    const rest = digits.slice(0, -3).replace(/\B(?=(\d{2})+(?!\d))/g, ',');
    return rest + ',' + last3;
  }

  // 123456 -> "₹1,234.56"; whole rupees drop the ".00" unless keepZeros.
  function formatPaise(paise, keepZeros) {
    if (paise === null || paise === undefined || !Number.isFinite(paise)) return '—';
    const neg = paise < 0;
    const abs = Math.abs(Math.round(paise));
    const rupees = Math.floor(abs / 100);
    const rem = abs % 100;
    let out = '₹' + groupIndian(String(rupees));
    if (rem !== 0 || keepZeros) out += '.' + String(rem).padStart(2, '0');
    return (neg ? '−' : '') + out;
  }

  // Plain number for an input box: 123450 -> "1234.50", 100 -> "1"
  function paiseToInput(paise) {
    if (paise === null || paise === undefined) return '';
    const rupees = Math.floor(paise / 100);
    const rem = paise % 100;
    return rem === 0 ? String(rupees) : rupees + '.' + String(rem).padStart(2, '0');
  }

  // Margin as a percentage of the selling price, one decimal place.
  function marginPercent(sellPaise, costPaise) {
    if (!sellPaise) return null;
    return Math.round(((sellPaise - costPaise) * 1000) / sellPaise) / 10;
  }

  return { parseRupees, formatPaise, paiseToInput, marginPercent, groupIndian, MAX_PAISE };
});
