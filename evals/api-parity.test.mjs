import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..');
const FACT_CHECK_CLI = join(ROOT, 'scripts', 'fact-check.mjs');
const FACT_CHECK_API = join(ROOT, 'scripts', 'api.mjs');

const sha = (buf) => createHash('sha256').update(buf).digest('hex');

function runCliSubprocess(argv, { cwd, stdin } = {}) {
  const res = spawnSync(process.execPath, [FACT_CHECK_CLI, ...argv], {
    encoding: 'utf8',
    ...(cwd !== undefined ? { cwd } : {}),
    ...(stdin !== undefined ? { input: stdin } : {}),
    maxBuffer: 16 * 1024 * 1024,
  });
  let json = null;
  try {
    json = JSON.parse(res.stdout);
  } catch {
    /* non-JSON */
  }
  return {
    status: res.status,
    stdout: res.stdout,
    stderr: res.stderr,
    json,
  };
}

function normalizeOutput(text, dirA, dirB, { ignoreSurfaceSha = false } = {}) {
  let out = String(text ?? '').replaceAll(dirA, '<DIR>').replaceAll(dirB, '<DIR>');
  if (ignoreSurfaceSha) {
    out = out.replace(/("surface_sha256":\s*")[a-f0-9]{64}(")/g, '$1<SURFACE_SHA>$2');
    out = out.replace(/(surface_sha256=)[a-f0-9]{64}/g, '$1<SURFACE_SHA>');
  }
  return out;
}

function setupFixtureDir(prefix) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  mkdirSync(join(dir, 'raw'), { recursive: true });
  writeFileSync(join(dir, 'raw', 'survey.md'), '# 调研\n\n样本 120 人，其中 78 人愿意复购。2024 年销量 1020 台。\n', 'utf8');
  writeFileSync(join(dir, 'raw', 'extra.md'), '# 补充\n\n门店 45 家。\n', 'utf8');
  writeFileSync(join(dir, 'deliverable.md'), '# 结论\n\n120 位受访者中 78 人愿意复购（占 65%）。2024 年销量 1020 台。\n', 'utf8');
  return dir;
}

test('api.mjs exports semver-stable programmatic entry and typed command helpers', async () => {
  const api = await import(FACT_CHECK_API);
  assert.equal(typeof api.FACT_CHECK_API_VERSION, 'string');
  assert.equal(typeof api.runFactCheck, 'function');
  assert.equal(typeof api.runLedger, 'function');
  assert.equal(typeof api.runSurface, 'function');
  assert.equal(typeof api.runAudit, 'function');
  assert.equal(typeof api.runGate, 'function');
});

test('ESM API and CLI subprocess produce 100% identical status, stdout, stderr, and JSON across ledger/surface/audit/gate', async () => {
  const { runFactCheck, runLedger, runSurface, runAudit, runGate } = await import(FACT_CHECK_API);
  const cliDir = setupFixtureDir('fc-parity-cli-');
  const esmDir = setupFixtureDir('fc-parity-esm-');

  try {
    const assertParity = async (label, argv, { useCwd = false, stdin, esmFn = runFactCheck, esmArgv = argv, ignoreSurfaceSha = false } = {}) => {
      const cliArgv = argv.map((a) => a.replaceAll('<DIR>', cliDir));
      const apiArgv = esmArgv.map((a) => a.replaceAll('<DIR>', esmDir));
      const cliOpts = useCwd ? { cwd: cliDir, stdin } : { stdin };
      const apiOpts = useCwd ? { cwd: esmDir, stdin } : { stdin };

      const cliRes = runCliSubprocess(cliArgv, cliOpts);
      const origCwd = process.cwd();
      const apiRes = await esmFn(apiArgv, apiOpts);
      assert.equal(process.cwd(), origCwd, `${label}: ESM API must never mutate process.cwd()`);

      assert.equal(apiRes.status, cliRes.status, `${label}: status mismatch (esm=${apiRes.status}, cli=${cliRes.status})\nesm stderr=${apiRes.stderr}\ncli stderr=${cliRes.stderr}`);
      assert.equal(
        normalizeOutput(apiRes.stdout, cliDir, esmDir, { ignoreSurfaceSha }),
        normalizeOutput(cliRes.stdout, cliDir, esmDir, { ignoreSurfaceSha }),
        `${label}: stdout mismatch`,
      );
      assert.equal(
        normalizeOutput(apiRes.stderr, cliDir, esmDir, { ignoreSurfaceSha }),
        normalizeOutput(cliRes.stderr, cliDir, esmDir, { ignoreSurfaceSha }),
        `${label}: stderr mismatch`,
      );
      if (cliRes.json !== null) {
        assert.deepEqual(
          JSON.parse(normalizeOutput(JSON.stringify(apiRes.json), cliDir, esmDir, { ignoreSurfaceSha })),
          JSON.parse(normalizeOutput(JSON.stringify(cliRes.json), cliDir, esmDir, { ignoreSurfaceSha })),
          `${label}: parsed json mismatch`,
        );
      } else {
        assert.equal(apiRes.json, null, `${label}: expected json=null for non-JSON output`);
      }
      return { cliRes, apiRes };
    };

    // 1. Help & CLI error exit code 2
    await assertParity('root --help', ['--help']);
    await assertParity('unknown flag', ['ledger', 'validate', '--bogus-flag', '<DIR>/source-index.json']);
    await assertParity('unknown command', ['nonexistent-cmd']);

    // 2. ledger init (with custom cwd + relative path!)
    await assertParity(
      'ledger init (relative cwd)',
      ['ledger', 'init', 'source-index.json', '--source-root', 'raw'],
      { useCwd: true, esmFn: runLedger, esmArgv: ['init', 'source-index.json', '--source-root', 'raw'] },
    );

    // 3. ledger register (failure: missing --provenance)
    await assertParity(
      'ledger register missing provenance',
      ['ledger', 'register', '<DIR>/source-index.json', '--id', 'src-survey', '--path', 'survey.md', '--kind', 'document', '--role', '调研'],
    );

    // 4. ledger register (valid)
    await assertParity(
      'ledger register valid',
      [
        'ledger', 'register', '<DIR>/source-index.json',
        '--id', 'src-survey', '--path', 'survey.md', '--kind', 'document',
        '--role', '主调研', '--provenance', 'source', '--stamp',
      ],
      { esmFn: runLedger, esmArgv: [
        'register', '<DIR>/source-index.json',
        '--id', 'src-survey', '--path', 'survey.md', '--kind', 'document',
        '--role', '主调研', '--provenance', 'source', '--stamp',
      ] },
    );

    // 5. ledger register-batch via stdin (zero subprocess, no fd 0 blocking!)
    const batchPayload = JSON.stringify([
      {
        id: 'src-extra',
        path: 'extra.md',
        kind: 'document',
        role: '补充材料',
        provenance: 'source',
        coverage: 'partial',
        read_scope: '仅正文',
        gap_scope: '附录未读',
        reason: '附录未提供',
        impact: '分区域门店数不可核对',
      },
    ]);
    await assertParity(
      'ledger register-batch stdin',
      ['ledger', 'register-batch', '<DIR>/source-index.json'],
      { stdin: batchPayload },
    );

    // 5b. ledger register-batch via --batch-file (relative path resolved via cwd)
    const batchFilePayload = JSON.stringify([
      {
        id: 'src-unread',
        path: 'unread-book.pdf',
        kind: 'document',
        role: '未读参考书',
        provenance: 'source',
        coverage: 'unread',
        gap_scope: '全书未读',
        reason: '本轮时间有限',
        impact: '缺少长周期历史对比',
      },
    ]);
    writeFileSync(join(cliDir, 'batch-unread.json'), batchFilePayload, 'utf8');
    writeFileSync(join(esmDir, 'batch-unread.json'), batchFilePayload, 'utf8');
    await assertParity(
      'ledger register-batch --batch-file',
      ['ledger', 'register-batch', 'source-index.json', '--batch-file', 'batch-unread.json'],
      { useCwd: true, esmFn: runLedger, esmArgv: ['register-batch', 'source-index.json', '--batch-file', 'batch-unread.json'] },
    );

    // 6. ledger blind-spot
    await assertParity(
      'ledger blind-spot',
      [
        'ledger', 'blind-spot', '<DIR>/source-index.json',
        '--gap-scope', 'Q4 尚未截止', '--reason', '采样窗口至 Q3', '--impact', '不可外推全年',
      ],
    );

    // 7. ledger stamp (verifies stderr message captured cleanly & parity!)
    await assertParity(
      'ledger stamp',
      ['ledger', 'stamp', '<DIR>/source-index.json', '--strict-files'],
    );

    // 8. ledger validate (JSON & --text)
    await assertParity('ledger validate json', ['ledger', 'validate', '<DIR>/source-index.json', '--strict-files']);
    await assertParity('ledger validate text', ['ledger', 'validate', '<DIR>/source-index.json', '--strict-files', '--text']);

    // 9. surface (same dir exact byte-for-byte hash parity + twin dirs with --out)
    const sameDirCliSurf = runCliSubprocess(['surface', 'deliverable.md', '--source-index', 'source-index.json'], { cwd: cliDir });
    const sameDirApiSurf = await runSurface(['deliverable.md', '--source-index', 'source-index.json'], { cwd: cliDir });
    assert.equal(sameDirApiSurf.status, sameDirCliSurf.status);
    assert.equal(sameDirApiSurf.stdout, sameDirCliSurf.stdout, 'same-dir surface stdout + surface_sha256 must be byte-for-byte identical');
    assert.equal(sameDirApiSurf.stderr, sameDirCliSurf.stderr);

    const { cliRes: cliSurf, apiRes: apiSurf } = await assertParity(
      'surface with source-index',
      ['surface', 'deliverable.md', '--source-index', 'source-index.json', '--out', 'surface.json'],
      { useCwd: true, esmFn: runSurface, esmArgv: ['deliverable.md', '--source-index', 'source-index.json', '--out', 'surface.json'], ignoreSurfaceSha: true },
    );
    await assertParity(
      'surface --text',
      ['surface', '<DIR>/deliverable.md', '--source-index', '<DIR>/source-index.json', '--text'],
      { ignoreSurfaceSha: true },
    );

    // 10. audit (draft with pending -> pass with warning) and gate (pending -> fail; resolved -> pass)
    const writeAuditFiles = (dir, surfDoc) => {
      const idxDoc = JSON.parse(readFileSync(join(dir, 'source-index.json'), 'utf8'));
      const u65 = surfDoc.unmatched_in_sources.find((u) => u.surface === '65');
      const base = {
        contract_version: 'fact-audit/1.1.0',
        artifact: { path: 'deliverable.md', sha256: sha(readFileSync(join(dir, 'deliverable.md'))) },
        source_index: { path: 'source-index.json', index_sha256: idxDoc.index_sha256, read_at: '2026-12-09' },
        surface: { path: 'surface.json', sha256: surfDoc.surface_sha256, unmatched_count: surfDoc.unmatched_in_sources.length },
        checker: 'api-parity.test',
        checked_at: '2026-12-09',
        blind_spots: idxDoc.blind_spots,
        suspects: [
          {
            id: u65.id,
            surface: '65',
            location: { line: u65.line },
            kind: 'miscalc',
            class: 'derived',
            check: { op: 'pct', numerator: 78, denominator: 120, reported: '65%', recomputed: '65%', agrees: true },
            evidence: { source_id: 'src-survey', anchor: { kind: 'line', value: '3' } },
            verdict: 'correct',
            decided_by: 'agent',
            finding: '78/120=65%',
          },
        ],
      };
      writeFileSync(join(dir, 'audit-ok.json'), JSON.stringify(base, null, 2));
      const pending = structuredClone(base);
      pending.suspects[0].verdict = 'pending';
      writeFileSync(join(dir, 'audit-pending.json'), JSON.stringify(pending, null, 2));
    };

    writeAuditFiles(cliDir, cliSurf.json);
    writeAuditFiles(esmDir, apiSurf.json);

    await assertParity('audit pending (pass w/ warning)', ['audit', 'audit-pending.json'], {
      useCwd: true,
      esmFn: runAudit,
      esmArgv: ['audit-pending.json'],
    });
    await assertParity('gate pending (fail)', ['gate', 'audit-pending.json'], {
      useCwd: true,
      esmFn: runGate,
      esmArgv: ['audit-pending.json'],
    });
    await assertParity('gate valid (pass)', ['gate', 'audit-ok.json'], {
      useCwd: true,
      esmFn: runGate,
      esmArgv: ['audit-ok.json'],
    });
    await assertParity('gate valid --text', ['gate', '<DIR>/audit-ok.json', '--text']);

    // 11. ledger import-analysis parity
    const makeDownstream = (baseDir) => {
      const analysisDir = join(baseDir, 'analysis-run');
      const downstreamDir = join(baseDir, 'downstream');
      mkdirSync(analysisDir, { recursive: true });
      mkdirSync(join(downstreamDir, 'raw'), { recursive: true });
      writeFileSync(join(analysisDir, 'report.md'), '# 分析\n\n复购率 65%。\n', 'utf8');
      writeFileSync(join(analysisDir, 'metrics.json'), JSON.stringify({ rate: 0.65 }), 'utf8');
      writeFileSync(
        join(analysisDir, 'verified-analysis.json'),
        JSON.stringify({
          contract_version: 'verified-analysis/1.0.0',
          source_id: 'va-test',
          report_path: 'report.md',
          kind: 'document',
          role: '已验证分析',
          method: 'test-box/v3',
          source_index: '../source-index.json',
          derived_from_sources: ['src-survey', 'src-extra'],
          analysis_artifacts: [{ role: 'metrics', path: 'metrics.json' }],
        }, null, 2),
      );
    };
    makeDownstream(cliDir);
    makeDownstream(esmDir);

    await assertParity('downstream init', ['ledger', 'init', '<DIR>/downstream/source-index.json', '--source-root', 'raw']);
    await assertParity('downstream import-analysis', [
      'ledger', 'import-analysis', '<DIR>/downstream/source-index.json',
      '--from-analysis', '<DIR>/analysis-run', '--stamp', '--strict-files',
    ]);
    await assertParity('downstream validate', [
      'ledger', 'validate', '<DIR>/downstream/source-index.json', '--strict-files',
    ]);

    // 12. Repaired lineage register / update preservation / strict-files tamper / nested surface --out parity
    for (const baseDir of [cliDir, esmDir]) {
      mkdirSync(join(baseDir, 'work'), { recursive: true });
      writeFileSync(join(baseDir, 'raw', 'dirty.csv'), 'id,v\n1,88\nid,v\n2,66\n', 'utf8');
      writeFileSync(join(baseDir, 'work', 'clean.csv'), 'id,v\n1,88\n2,66\n', 'utf8');
      writeFileSync(join(baseDir, 'work', 'repair.py'), 'print("clean")\n', 'utf8');
      writeFileSync(join(baseDir, 'work', 'repair-log.md'), '# Log\n- removed dup header\n', 'utf8');
      writeFileSync(join(baseDir, 'norm.jsonl'), '{"record_id":"1","v":88}\n{"record_id":"2","v":66}\n', 'utf8');
    }
    const repArts = JSON.stringify([
      { role: 'repaired_working_file', path: 'work/clean.csv' },
      { role: 'repair_script', path: 'work/repair.py' },
      { role: 'repair_log', path: 'work/repair-log.md' },
    ]);
    await assertParity('repaired lineage register', [
      'ledger', 'register', '<DIR>/source-index.json',
      '--id', 'src-rep', '--path', 'dirty.csv', '--kind', 'corpus',
      '--role', '清洗语料', '--provenance', 'source',
      '--mode', 'normalized_corpus', '--audit-path', 'norm.jsonl',
      '--audit-method', 'quali-ingest/1.0 | repaired_from: 去重表头',
      '--analysis-artifacts', repArts, '--stamp', '--strict-files',
    ]);
    await assertParity('repaired lineage update notes preserves artifacts', [
      'ledger', 'register', '<DIR>/source-index.json',
      '--id', 'src-rep', '--path', 'dirty.csv', '--kind', 'corpus',
      '--role', '清洗语料（更新备注）', '--provenance', 'source',
      '--notes', '保留修复产物', '--stamp', '--strict-files',
    ]);
    await assertParity(
      'surface --out nested missing parent dir',
      ['surface', 'deliverable.md', '--source-index', 'source-index.json', '--out', 'nested-out/a/b/surface.json'],
      { useCwd: true, esmFn: runSurface, esmArgv: ['deliverable.md', '--source-index', 'source-index.json', '--out', 'nested-out/a/b/surface.json'], ignoreSurfaceSha: true },
    );
    writeFileSync(join(cliDir, 'work', 'repair-log.md'), '# Log\n- tampered\n', 'utf8');
    writeFileSync(join(esmDir, 'work', 'repair-log.md'), '# Log\n- tampered\n', 'utf8');
    await assertParity('repaired lineage tampered log validate --strict-files', [
      'ledger', 'validate', '<DIR>/source-index.json', '--strict-files',
    ]);
  } finally {
    rmSync(cliDir, { recursive: true, force: true });
    rmSync(esmDir, { recursive: true, force: true });
  }
});
