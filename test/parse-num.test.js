const test = require('node:test');
const assert = require('node:assert/strict');
const { parseNum } = require('../src/googlesheets');

test('parseNum reads displayed sheet values', () => {
  assert.equal(parseNum('1,234.56'), 1234.56);
  assert.equal(parseNum('$12.00'), 12);
  assert.equal(parseNum('-144,493'), -144493);
  assert.equal(parseNum('- 144,493'), -144493);
  assert.equal(parseNum('(1,234)'), -1234);
  assert.equal(parseNum('12.5%'), 0.125);
});

test('parseNum returns null for blanks and placeholders', () => {
  assert.equal(parseNum(''), null);
  assert.equal(parseNum(undefined), null);
  assert.equal(parseNum('-'), null);
  assert.equal(parseNum('—'), null);
});
