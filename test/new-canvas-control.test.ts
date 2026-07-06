import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { NEW_CANVAS_CONTROL } from '../src/adapters/claude-design.js';

test('NEW_CANVAS_CONTROL: matches the current live "start a blank project" control', () => {
  // The label reported by the live claude.ai/design UI (create_canvas tripped on
  // it because the old regex only knew "new"/"create" phrasings).
  assert.ok(NEW_CANVAS_CONTROL.test('…or start a blank project'));
  assert.ok(NEW_CANVAS_CONTROL.test('Start a blank project'));
});

test('NEW_CANVAS_CONTROL: still matches the earlier known phrasings', () => {
  for (const label of ['New design', 'New canvas', 'Create a design', 'Start a new project']) {
    assert.ok(NEW_CANVAS_CONTROL.test(label), `should match "${label}"`);
  }
});

test('NEW_CANVAS_CONTROL: does not match unrelated controls', () => {
  for (const label of ['Delete', 'Share', 'Export', 'Add a comment']) {
    assert.ok(!NEW_CANVAS_CONTROL.test(label), `should NOT match "${label}"`);
  }
});
