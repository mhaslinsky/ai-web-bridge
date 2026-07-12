import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { readFile } from 'node:fs/promises';
import { chromium } from 'playwright';
import {
  NEW_CANVAS_CONTROL,
  DS_PICKER_TRIGGER,
  extractSidebarEntries,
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

test('NEW_CANVAS_CONTROL: does not match unrelated controls', () => {
  for (const label of ['Prototype', 'Delete', 'Share', 'Export', 'Add a comment']) {
    assert.ok(!NEW_CANVAS_CONTROL.test(label), `should NOT match "${label}"`);
  }
});

test('DS_PICKER_TRIGGER: uses the static label inside the current trigger', () => {
  assert.equal(DS_PICKER_TRIGGER, 'Design system');
});

test('extractSidebarEntries: reads the live table-row layout with an empty overlay anchor', async (testContext) => {
  const fixtureUrl = new URL('./fixtures/claude-design-sidebar-table.html', import.meta.url);
  const fixture = await readFile(fixtureUrl, 'utf8');
  const browser = await chromium.launch({ headless: true });
  testContext.after(() => browser.close());
  const page = await browser.newPage();
  await page.setContent(fixture);

  const entries = await page.evaluate(extractSidebarEntries);

  assert.deepEqual(entries, [
    {
      name: 'Document Types Reference',
      url: 'https://claude.ai/design/p/8a99f8aa-f4c8-4c7b-8846-894ff940171c',
      last_modified: '4 hours ago'
    }
  ]);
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
