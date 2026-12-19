'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { parseRupees, formatPaise, paiseToInput, marginPercent } = require('../public/money');

test('parseRupees accepts what people type', () => {
  assert.equal(parseRupees('1250'), 125000);
  assert.equal(parseRupees('1,250.5'), 125050);
  assert.equal(parseRupees('₹ 99.99'), 9999);
  assert.equal(parseRupees('Rs. 10'), 1000);
  assert.equal(parseRupees('0'), 0);
  assert.equal(parseRupees('.5'), 50);
  assert.equal(parseRupees('12.'), 1200);
  assert.equal(parseRupees(' 3000 '), 300000);
  assert.equal(parseRupees(45.1), 4510);
});

test('parseRupees has no floating-point rounding errors', () => {
  // 0.29 * 100 = 28.999999999999996 in floating point
  assert.equal(parseRupees('0.29'), 29);
  assert.equal(parseRupees('1.15'), 115);
  assert.equal(parseRupees('4.35'), 435);
  for (let r = 0; r < 300; r++) {
    for (const p of [0, 1, 9, 10, 29, 35, 57, 99]) {
      assert.equal(parseRupees(`${r}.${String(p).padStart(2, '0')}`), r * 100 + p);
    }
  }
});

test('parseRupees rejects bad input', () => {
  for (const bad of ['', ' ', '-5', 'abc', '1.234', '1..2', '12a', '1e5', null, undefined, {}, NaN, '99999999999999']) {
    assert.equal(parseRupees(bad), null, `should reject ${JSON.stringify(bad)}`);
  }
});

test('formatPaise uses Indian digit grouping', () => {
  assert.equal(formatPaise(0), '₹0');
  assert.equal(formatPaise(100), '₹1');
  assert.equal(formatPaise(125050), '₹1,250.50');
  assert.equal(formatPaise(12345678900), '₹12,34,56,789');
  assert.equal(formatPaise(10000000), '₹1,00,000');
  assert.equal(formatPaise(-5000), '−₹50');
  assert.equal(formatPaise(100, true), '₹1.00');
  assert.equal(formatPaise(null), '—');
});

test('paiseToInput round-trips through parseRupees', () => {
  for (const p of [0, 1, 50, 100, 12345, 300000, 999999]) {
    assert.equal(parseRupees(paiseToInput(p)), p);
  }
  assert.equal(paiseToInput(300000), '3000');
  assert.equal(paiseToInput(12345), '123.45');
});

test('marginPercent', () => {
  assert.equal(marginPercent(330000, 300000), 9.1);
  assert.equal(marginPercent(100, 100), 0);
  assert.equal(marginPercent(0, 100), null);
  assert.equal(marginPercent(100, 120), -20);
});
