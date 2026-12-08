import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { TemplateStore, WorkflowStore } from '../dist/index.js';

test('WorkflowStore.updateNote persists, normalizes, clears, and preserves note across clone & templates', () => {
  const prevHome = process.env.TMIND_HOME;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tmind-note-core-test-'));
  process.env.TMIND_HOME = tmpDir;

  try {
    const store = new WorkflowStore();
    const templates = new TemplateStore();
    const created = store.create('发布流水线');
    const saved = store.save({
      ...created,
      inputs: [{ key: 'env', label: '环境', type: 'text', required: true }],
    });

    // Save multiline note with CRLF normalization
    const noted = store.updateNote(saved.id, '发布前核对：\r\n- [ ] 跑通单测\r\n- [x] 同步文档');
    assert.ok(noted);
    assert.equal(noted.note, '发布前核对：\n- [ ] 跑通单测\n- [x] 同步文档');
    assert.equal(noted.name, '发布流水线');
    assert.deepEqual(noted.inputs, saved.inputs);

    // Reload from disk
    const reloaded = store.load(saved.id);
    assert.equal(reloaded?.note, '发布前核对：\n- [ ] 跑通单测\n- [x] 同步文档');

    // Clone preserves note
    const cloned = store.clone(reloaded, '发布流水线副本');
    assert.equal(cloned.note, '发布前核对：\n- [ ] 跑通单测\n- [x] 同步文档');

    // Save as template & instantiate preserves note
    const tpl = templates.saveFromWorkflow(reloaded, '发布模板', { clearParams: true });
    assert.equal(tpl.note, '发布前核对：\n- [ ] 跑通单测\n- [x] 同步文档');
    const fromTpl = templates.instantiate(tpl.id, '新发布', store);
    assert.equal(fromTpl.note, '发布前核对：\n- [ ] 跑通单测\n- [x] 同步文档');

    // Whitespace-only note clears the field
    const cleared = store.updateNote(saved.id, '   \n\t  ');
    assert.ok(cleared);
    assert.equal(cleared.note, undefined);
    assert.equal('note' in cleared, false);
    assert.equal(store.load(saved.id)?.note, undefined);

    // Missing or unsafe IDs return undefined
    assert.equal(store.updateNote('wf_missing', 'hello'), undefined);
    assert.equal(store.updateNote('../escape', 'hello'), undefined);
  } finally {
    if (prevHome === undefined) delete process.env.TMIND_HOME;
    else process.env.TMIND_HOME = prevHome;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
