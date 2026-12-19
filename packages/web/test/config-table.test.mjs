import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';

function loadTsModule(relPath) {
  const filePath = path.resolve(import.meta.dirname, relPath);
  const src = fs.readFileSync(filePath, 'utf-8');
  const transpiled = ts.transpileModule(src, {
    compilerOptions: {
      module: ts.ModuleKind.ESNext,
      target: ts.ScriptTarget.ES2022,
    },
  }).outputText;
  const encoded = Buffer.from(transpiled, 'utf-8').toString('base64');
  return import(`data:text/javascript;base64,${encoded}`);
}

const {
  resolveTableCellOptions,
  applyTableCellChange,
  isTableCellEditable,
  resolveInheritedCellDisplay,
  classifyListTableColumns,
  hasListRowTextContent,
  resolveListRowTone,
} = await loadTsModule('../src/config-table.ts');

test('resolveTableCellOptions resolves cascading options and filters allowedOptions', () => {
  const col = {
    key: 'model',
    label: '模型',
    type: 'select',
    dependsOn: 'backend',
    optionsByDependsOn: {
      t3: [
        { label: '默认', value: '' },
        { label: 'Gemini', value: 'antigravity_2/gemini-4-neon' },
      ],
      claude: [
        { label: '默认', value: '' },
        { label: 'Sonnet', value: 'claude:sonnet' },
      ],
    },
  };
  const rowMeta = { id: 'git-commit', label: 'Git 提交' };

  const t3Opts = resolveTableCellOptions(col, rowMeta, { backend: 't3', model: '' });
  assert.deepEqual(
    t3Opts.map((o) => o.value),
    ['', 'antigravity_2/gemini-4-neon']
  );

  const claudeOpts = resolveTableCellOptions(col, rowMeta, { backend: 'claude', model: '' });
  assert.deepEqual(
    claudeOpts.map((o) => o.value),
    ['', 'claude:sonnet']
  );

  const restrictedMeta = {
    id: 'custom',
    label: 'Custom',
    allowedOptions: { model: ['claude:sonnet'] },
  };
  const restrictedOpts = resolveTableCellOptions(col, restrictedMeta, {
    backend: 'claude',
    model: '',
  });
  assert.deepEqual(
    restrictedOpts.map((o) => o.value),
    ['claude:sonnet']
  );
});

test('applyTableCellChange clears incompatible dependent column values when parent changes', () => {
  const columns = [
    {
      key: 'backend',
      label: 'Agent 后端',
      type: 'select',
      options: [
        { label: 'T3 Code', value: 't3' },
        { label: 'Claude Code', value: 'claude' },
      ],
    },
    {
      key: 'model',
      label: '模型',
      type: 'select',
      dependsOn: 'backend',
      optionsByDependsOn: {
        t3: [
          { label: '默认', value: '' },
          { label: 'Gemini', value: 'antigravity_2/gemini-4-neon' },
        ],
        claude: [
          { label: '默认', value: '' },
          { label: 'Sonnet', value: 'claude:sonnet' },
        ],
      },
    },
  ];
  const rowMeta = { id: 'coding', label: '强推理' };

  const next = applyTableCellChange(
    columns,
    rowMeta,
    { backend: 't3', model: 'antigravity_2/gemini-4-neon' },
    'backend',
    'claude'
  );
  assert.equal(next.backend, 'claude');
  assert.equal(next.model, '');
});

test('isTableCellEditable, resolveInheritedCellDisplay, and seedFromInheritOnEnable work together', () => {
  const fields = [
    {
      key: 'profiles',
      label: '全局档位',
      type: 'table',
      columns: [
        {
          key: 'backend',
          label: 'Agent 后端',
          type: 'select',
          options: [{ label: 'T3 Code', value: 't3' }],
        },
        {
          key: 'model',
          label: '模型',
          type: 'select',
          dependsOn: 'backend',
          optionsByDependsOn: {
            t3: [
              { label: '默认模型', value: '' },
              { label: '★ Antigravity · gemini-4-hydrogen', value: 'antigravity_2/gemini-4-hydrogen' },
            ],
          },
        },
      ],
      rows: [{ id: 'balanced', label: '均衡' }],
    },
    {
      key: 'callers',
      label: '插件分配',
      type: 'table',
      columns: [
        {
          key: 'mode',
          label: '配置方式',
          type: 'select',
          options: [
            { label: '均衡', value: 'balanced' },
            { label: '自定义', value: 'custom' },
          ],
        },
        {
          key: 'backend',
          label: 'Agent 后端',
          type: 'select',
          options: [{ label: 'T3 Code', value: 't3' }],
          editableWhen: { field: 'mode', equals: 'custom' },
          inheritDisplay: { tableKey: 'profiles', rowField: 'mode', sourceColumnKey: 'backend' },
          seedFromInheritOnEnable: true,
        },
        {
          key: 'model',
          label: '模型',
          type: 'select',
          dependsOn: 'backend',
          editableWhen: { field: 'mode', equals: 'custom' },
          inheritDisplay: {
            tableKey: 'profiles',
            rowField: 'mode',
            sourceColumnKey: 'model',
            emptyLabel: '默认模型',
          },
          seedFromInheritOnEnable: true,
        },
      ],
      rows: [{ id: 'git-commit', label: 'Git 自动提交' }],
    },
  ];

  const allValues = {
    profiles: {
      balanced: { backend: 't3', model: 'antigravity_2/gemini-4-hydrogen' },
    },
    callers: {
      'git-commit': { mode: 'balanced', backend: '', model: '' },
    },
  };

  const callerCols = fields[1].columns;
  const rowMeta = fields[1].rows[0];
  const inheritedRow = allValues.callers['git-commit'];

  assert.equal(isTableCellEditable(callerCols[0], inheritedRow), true);
  assert.equal(isTableCellEditable(callerCols[1], inheritedRow), false);
  assert.equal(
    resolveInheritedCellDisplay(callerCols[1], rowMeta, inheritedRow, fields, allValues),
    'T3 Code'
  );
  assert.equal(
    resolveInheritedCellDisplay(callerCols[2], rowMeta, inheritedRow, fields, allValues),
    '★ Antigravity · gemini-4-hydrogen'
  );

  // Switching mode -> custom seeds empty editable columns from inherited profile
  const customRow = applyTableCellChange(
    callerCols,
    rowMeta,
    inheritedRow,
    'mode',
    'custom',
    allValues
  );
  assert.equal(customRow.mode, 'custom');
  assert.equal(customRow.backend, 't3');
  assert.equal(customRow.model, 'antigravity_2/gemini-4-hydrogen');
  assert.equal(isTableCellEditable(callerCols[1], customRow), true);
});

test('classifyListTableColumns, hasListRowTextContent, and resolveListRowTone work generically', () => {
  const columns = [
    {
      key: 'platform',
      label: '平台',
      type: 'select',
      role: 'meta',
      options: [{ label: 'iOS', value: 'ios' }],
    },
    {
      key: 'trigger',
      label: '触发场景',
      type: 'textarea',
      role: 'primary',
    },
    {
      key: 'workaround',
      label: '解法',
      type: 'textarea',
      role: 'secondary',
    },
    {
      key: 'status',
      label: '状态',
      type: 'select',
      role: 'meta',
      options: [
        { label: '生效中', value: 'active', badgeTone: 'success' },
        { label: '删除', value: 'delete', badgeTone: 'danger' },
      ],
    },
  ];

  const classified = classifyListTableColumns(columns);
  assert.equal(classified.primaryColumn?.key, 'trigger');
  assert.deepEqual(
    classified.secondaryColumns.map((c) => c.key),
    ['workaround']
  );
  assert.deepEqual(
    classified.metaColumns.map((c) => c.key),
    ['platform', 'status']
  );

  assert.equal(hasListRowTextContent(columns, { trigger: '', workaround: '   ' }), false);
  assert.equal(hasListRowTextContent(columns, { trigger: '弹窗', workaround: '' }), true);

  const rowMeta = { id: 'k1', label: 'K-01' };
  assert.equal(
    resolveListRowTone(classified.metaColumns, rowMeta, { platform: 'ios', status: 'active' }),
    'success'
  );
  assert.equal(
    resolveListRowTone(classified.metaColumns, rowMeta, { platform: 'ios', status: 'delete' }),
    'danger'
  );
});
