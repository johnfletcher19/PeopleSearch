import test from 'node:test';
import assert from 'node:assert/strict';
import { isDemoMode } from '../src/mode.js';

test('the public root stays in demo mode until live setup is explicitly ready', () => {
  assert.equal(isDemoMode('', false, 'johnfletcher19.github.io'), true);
  assert.equal(isDemoMode('?emulator=1', false, 'johnfletcher19.github.io'), true);
  assert.equal(isDemoMode('', true, 'johnfletcher19.github.io'), false);
  assert.equal(isDemoMode('?demo=1', true, 'johnfletcher19.github.io'), true);
});

test('an explicit local emulator uses Firebase emulators without switching on live data', () => {
  assert.equal(isDemoMode('?emulator=1', false, 'localhost'), false);
  assert.equal(isDemoMode('?emulator=1', false, '127.0.0.1'), false);
  assert.equal(isDemoMode('?emulator=1&demo=1', false, 'localhost'), true);
});
