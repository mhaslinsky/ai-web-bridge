import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import {
  NEW_CANVAS_CONTROL,
  DS_PICKER_TRIGGER,
  requireDiscoveredDesigns
} from '../src/adapters/claude-design.js';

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

test('NEW_CANVAS_CONTROL: matches the current Prototype type-picker entry', () => {
  assert.ok(NEW_CANVAS_CONTROL.test('Prototype'));
});

test('NEW_CANVAS_CONTROL: does not match unrelated controls', () => {
  for (const label of ['Delete', 'Share', 'Export', 'Add a comment']) {
    assert.ok(!NEW_CANVAS_CONTROL.test(label), `should NOT match "${label}"`);
  }
});

test('DS_PICKER_TRIGGER: matches the live "Choose design systems" trigger, not the bare label', () => {
  // Verified live: the real trigger's aria-label is "Choose design systems".
  assert.ok(DS_PICKER_TRIGGER.test('Choose design systems'));
  assert.ok(DS_PICKER_TRIGGER.test('Choose design system'));
  // The page also has a plain "Design system" label button — the old broad
  // /design system/ regex matched it and could hijack the .first() click.
  assert.ok(!DS_PICKER_TRIGGER.test('Design system'));
});

test('requireDiscoveredDesigns: rejects a zero-entry scrape instead of reporting an empty workspace', () => {
  assert.throws(
    () => requireDiscoveredDesigns([]),
    /sidebar discovery returned no canvases.*locator may be stale/i
  );
});

test('requireDiscoveredDesigns: preserves discovered entries', () => {
  const entries = [{ name: 'Cairn UI ledger' }];
  assert.equal(requireDiscoveredDesigns(entries), entries);
});
