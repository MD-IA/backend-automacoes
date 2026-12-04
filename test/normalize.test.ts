import assert from 'node:assert/strict';
import { test } from 'node:test';
import { birthdayOf, digitsOnly, formatPersonName, minusDays, todayIn, toBrDate } from '../src/util/normalize.js';

test('toBrDate converte ISO sem depender de fuso', () => {
  assert.equal(toBrDate('1990-05-10'), '10/05/1990');
  assert.equal(toBrDate('1990-05-10T00:00:00.000Z'), '10/05/1990');
  assert.equal(toBrDate('10/05/1990'), '10/05/1990');
});

test('toBrDate rejeita datas inválidas ou vazias', () => {
  for (const v of ['', null, undefined, '0000-00-00', '1990-02-31', '31/02/1990', 'abc']) assert.equal(toBrDate(v), '');
});

test('birthdayOf', () => {
  assert.equal(birthdayOf('10/05/1990'), '10/05');
  assert.equal(birthdayOf(''), '');
});

test('digitsOnly', () => {
  assert.equal(digitsOnly('(67) 99695-3831'), '67996953831');
  assert.equal(digitsOnly(null), '');
});

test('formatPersonName trata "SOBRENOME, NOME" e caixa alta', () => {
  assert.equal(formatPersonName('SILVA, JOAO DA'), 'Joao Da Silva');
  assert.equal(formatPersonName('maria  souza'), 'Maria Souza');
  assert.equal(formatPersonName(''), '');
  assert.equal(formatPersonName(null), '');
});

test('minusDays e todayIn', () => {
  assert.equal(minusDays('2026-03-01', 1), '2026-02-28');
  assert.equal(minusDays('2026-01-01', 89), '2025-10-04');
  // 02:00 UTC ainda é "ontem" em São Paulo (UTC-3)
  assert.equal(todayIn('America/Sao_Paulo', new Date('2026-06-10T02:00:00Z')), '2026-06-09');
});
