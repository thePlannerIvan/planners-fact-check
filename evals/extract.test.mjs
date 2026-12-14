import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runFactCheck, runLedger } from '../scripts/api.mjs';
import { computeIndexSha256 } from '../scripts/lib/json-hash.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..');
const FACT_CHECK_CLI = join(ROOT, 'scripts', 'fact-check.mjs');

const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');

function runCli(argv, { cwd, env } = {}) {
  const res = spawnSync(process.execPath, [FACT_CHECK_CLI, ...argv], {
    encoding: 'utf8',
    ...(cwd !== undefined ? { cwd } : {}),
    ...(env !== undefined ? { env } : {}),
    maxBuffer: 16 * 1024 * 1024,
  });
  let json = null;
  try {
    json = JSON.parse(res.stdout);
  } catch {
    /* non-JSON */
  }
  return { status: res.status, stdout: res.stdout, stderr: res.stderr, json };
}

function makeEnvWithBin(binDir, { includeSystemPath = false } = {}) {
  const pathVal = includeSystemPath ? `${binDir}:${process.env.PATH || ''}` : binDir;
  return { ...process.env, PATH: pathVal };
}

function makeStubTool(binDir, name, scriptBody) {
  const toolPath = join(binDir, name);
  writeFileSync(toolPath, `#!/bin/sh\n${scriptBody}\n`, 'utf8');
  chmodSync(toolPath, 0o755);
  return toolPath;
}

test('Slice 1: ledger extract --help, legacy contract rejection, unknown --id, and clean unread/excluded skipping with zero tool probing', async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'fc-extract-s1-')));
  const emptyBin = join(dir, 'empty-bin');
  mkdirSync(emptyBin, { recursive: true });
  const emptyEnv = makeEnvWithBin(emptyBin);

  try {
    // 1. --help exits 0 and documents extract flags
    const helpRes = await runLedger(['extract', '--help'], { env: emptyEnv });
    assert.equal(helpRes.status, 0, helpRes.stderr);
    assert.match(helpRes.stdout, /--id/);
    assert.match(helpRes.stdout, /--force/);
    assert.match(helpRes.stdout, /--stamp/);

    // 2. Rejects legacy contract_version (2.0.0 / 2.1.0 / 3.0.0) without mutating disk or creating audit-sources/
    for (const oldVer of ['source-index/2.0.0', 'source-index/2.1.0', 'source-index/3.0.0']) {
      const legPath = join(dir, `legacy-${oldVer.split('/')[1]}.json`);
      const raw = JSON.stringify({
        contract_version: oldVer,
        source_root: '.',
        sources: [],
        blind_spots: [],
      }, null, 2);
      writeFileSync(legPath, raw, 'utf8');
      const res = await runLedger(['extract', legPath], { env: emptyEnv });
      assert.equal(res.status, 2, `${oldVer} must fail with exit 2`);
      assert.match(res.stderr, /unsupported_contract_version/);
      assert.equal(readFileSync(legPath, 'utf8'), raw, `${oldVer} must not mutate ledger`);
      assert.equal(existsSync(join(dir, 'audit-sources')), false, 'must not create audit-sources on failure');
    }

    // 3. Valid v4 ledger with unread, excluded, and plain .md runs with EMPTY PATH (proves lazy tool probing!)
    mkdirSync(join(dir, 'raw'), { recursive: true });
    writeFileSync(join(dir, 'raw', 'notes.md'), '# Notes\n\n销售额 500 万。\n', 'utf8');
    const idxPath = join(dir, 'source-index.json');
    assert.equal((await runLedger(['init', idxPath, '--source-root', 'raw'])).status, 0);
    assert.equal(
      (await runLedger(['register', idxPath, '--id', 'src-md', '--path', 'notes.md', '--provenance', 'source'])).status,
      0,
    );
    assert.equal(
      (await runLedger([
        'register', idxPath, '--id', 'src-unread', '--path', 'missing-book.pdf',
        '--coverage', 'unread', '--reason', '未购买', '--impact', '缺历史口径',
      ])).status,
      0,
    );
    assert.equal(
      (await runLedger([
        'register', idxPath, '--id', 'src-excluded', '--path', 'out-of-scope.docx',
        '--coverage', 'excluded', '--reason', '非目标区域', '--impact', '不含海外', '--stamp',
      ])).status,
      0,
    );

    const beforeDoc = JSON.parse(readFileSync(idxPath, 'utf8'));
    const resSkip = await runLedger(['extract', idxPath], { env: emptyEnv });
    assert.equal(resSkip.status, 0, `expected 0 with empty PATH, got ${resSkip.status}: ${resSkip.stderr}`);
    assert.equal(resSkip.json?.ok, true);
    assert.equal(resSkip.json?.command, 'extract');
    assert.equal(resSkip.json?.extracted, 0);
    assert.equal(resSkip.json?.reused, 0);
    assert.equal(resSkip.json?.skipped, 3);
    assert.equal(resSkip.json?.changed, false);
    assert.equal(resSkip.json?.index_sha256, beforeDoc.index_sha256, 'unchanged extract preserves existing index_sha256');
    assert.equal(existsSync(join(dir, 'audit-sources')), false, 'no files extracted -> audit-sources not created');

    // 4. Unknown --id fails cleanly
    const unknownRes = await runLedger(['extract', idxPath, '--id', 'src-nonexistent'], { env: emptyEnv });
    assert.equal(unknownRes.status, 2);
    assert.match(unknownRes.stderr, /src-nonexistent/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Slice 2: .pdf extraction via pdftotext -layout wraps pages with === PAGE n ===, writes atomically under lock, and supports --stamp', async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'fc-extract-s2-')));
  const binDir = join(dir, 'bin');
  const rawDir = join(dir, 'raw');
  mkdirSync(binDir, { recursive: true });
  mkdirSync(rawDir, { recursive: true });

  // Stub pdftotext verifying `-layout <file> -` arguments and emitting multi-page text with blank interior page + trailing form-feed
  const logFile = join(dir, 'pdftotext.log');
  makeStubTool(binDir, 'pdftotext', `
printf '%s\\n' "$*" >> "${logFile}"
if [ "$1" != "-layout" ] || [ "$3" != "-" ]; then
  echo "bad args: $*" >&2
  exit 9
fi
printf 'Cover Page 2024\\r\\nRevenue 1200\\f   \\fPage 3 Retention 65%%\\f\\f'
`);
  const env = makeEnvWithBin(binDir);

  try {
    const pdfBytes = Buffer.from('%PDF-1.4 fake binary bytes\n');
    writeFileSync(join(rawDir, 'report.pdf'), pdfBytes);
    const idxPath = join(dir, 'source-index.json');
    assert.equal((await runLedger(['init', idxPath, '--source-root', 'raw'])).status, 0);
    assert.equal(
      (await runLedger(['register', idxPath, '--id', 'src-pdf', '--path', 'report.pdf', '--provenance', 'source'])).status,
      0,
    );

    const extRes = await runLedger(['extract', idxPath, '--stamp'], { env });
    assert.equal(extRes.status, 0, `extract failed: ${extRes.stderr} ${extRes.stdout}`);
    assert.equal(extRes.json?.ok, true);
    assert.equal(extRes.json?.extracted, 1);
    assert.equal(extRes.json?.reused, 0);
    assert.equal(extRes.json?.changed, true);
    assert.match(extRes.json?.index_sha256 || '', /^[a-f0-9]{64}$/);

    // Verify companion text has exact === PAGE n === wrapping (preserving page 3 index after blank page 2, stripping trailing blank page 4)
    const companionPath = join(dir, 'audit-sources', 'src-pdf.txt');
    assert.equal(existsSync(companionPath), true);
    const companionText = readFileSync(companionPath, 'utf8');
    assert.equal(
      companionText,
      '=== PAGE 1 ===\nCover Page 2024\nRevenue 1200\n\n=== PAGE 2 ===\n\n\n=== PAGE 3 ===\nPage 3 Retention 65%\n',
    );

    // Verify updated source-index/4.0.0 entry fields & hashes
    const doc = JSON.parse(readFileSync(idxPath, 'utf8'));
    const entry = doc.sources.find((s) => s.source_id === 'src-pdf');
    assert.equal(entry.origin.sha256, sha256(pdfBytes));
    assert.equal(entry.origin.bytes, pdfBytes.length);
    assert.equal(entry.audit_layer.mode, 'audit_companion');
    assert.equal(entry.audit_layer.path, 'audit-sources/src-pdf.txt');
    assert.equal(entry.audit_layer.sha256, sha256(Buffer.from(companionText, 'utf8')));
    assert.equal(entry.audit_layer.derived_from_sha256, sha256(pdfBytes));
    assert.equal(entry.audit_layer.method, 'pdftotext-layout');
    assert.equal(entry.audit_layer.anchor_marks, '=== PAGE n ===');
    assert.equal(doc.index_sha256, computeIndexSha256(doc));

    // Must pass strict ledger validate!
    const valRes = await runLedger(['validate', idxPath, '--strict-files']);
    assert.equal(valRes.status, 0, `${valRes.stdout} ${valRes.stderr}`);
    assert.equal(valRes.json?.valid, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Slice 3: Office routing (.docx/.odt/.rtf -> pandoc with soffice fallback; .doc/.ppt/.pptx -> soffice + pdftotext) and missing-tool failure', async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'fc-extract-s3-')));
  const rawDir = join(dir, 'raw');
  const fullBin = join(dir, 'bin-full');
  const noPandocBin = join(dir, 'bin-no-pandoc');
  const emptyBin = join(dir, 'bin-empty');
  mkdirSync(rawDir, { recursive: true });
  mkdirSync(fullBin, { recursive: true });
  mkdirSync(noPandocBin, { recursive: true });
  mkdirSync(emptyBin, { recursive: true });

  const callLog = join(dir, 'calls.log');

  const pandocScript = `
echo "pandoc:$*" >> "${callLog}"
printf 'Pandoc body for %s\\r\\nMetric 88%%\\r\\n' "$1"
`;
  const sofficeScript = `
echo "soffice:$*" >> "${callLog}"
OUTDIR=""
PREV=""
SRC=""
for arg in "$@"; do
  if [ "$PREV" = "--outdir" ]; then
    OUTDIR="$arg"
  fi
  PREV="$arg"
  SRC="$arg"
done
BASE=$(basename "$SRC")
printf 'converted:%s' "$BASE" > "$OUTDIR/\${BASE%.*}.pdf"
`;
  const pdftotextScript = `
echo "pdftotext:$*" >> "${callLog}"
CONTENT=$(cat "$2")
printf 'Slide 1 (%s)\\fSlide 2 value 42\\f' "$CONTENT"
`;

  makeStubTool(fullBin, 'pandoc', pandocScript);
  makeStubTool(fullBin, 'soffice', sofficeScript);
  makeStubTool(fullBin, 'pdftotext', pdftotextScript);

  // noPandocBin has ONLY soffice + pdftotext (no pandoc!)
  makeStubTool(noPandocBin, 'soffice', sofficeScript);
  makeStubTool(noPandocBin, 'pdftotext', pdftotextScript);

  // Use /bin and /usr/bin ONLY for POSIX shell utilities (basename, cat) inside stub scripts?
  // Wait: put a tiny helper or use absolute /bin/cat and /usr/bin/basename inside stubs so PATH stays strictly isolated!
  // Let's rewrite stubs using pure shell builtins (no external basename/cat needed!) so PATH has ZERO system dirs!
  const sofficePure = `
echo "soffice:$*" >> "${callLog}"
OUTDIR=""
PREV=""
SRC=""
for arg in "$@"; do
  if [ "$PREV" = "--outdir" ]; then
    OUTDIR="$arg"
  fi
  PREV="$arg"
  SRC="$arg"
done
BASE="\${SRC##*/}"
STEM="\${BASE%.*}"
printf 'converted:%s' "$BASE" > "$OUTDIR/$STEM.pdf"
`;
  const pdftotextPure = `
echo "pdftotext:$*" >> "${callLog}"
IFS= read -r CONTENT < "$2"
printf 'Slide 1 (%s)\\fSlide 2 value 42\\f' "$CONTENT"
`;
  makeStubTool(fullBin, 'soffice', sofficePure);
  makeStubTool(fullBin, 'pdftotext', pdftotextPure);
  makeStubTool(noPandocBin, 'soffice', sofficePure);
  makeStubTool(noPandocBin, 'pdftotext', pdftotextPure);

  try {
    const files = [
      ['src-docx', 'a.docx'],
      ['src-odt', 'b.odt'],
      ['src-rtf', 'c.rtf'],
      ['src-doc', 'd.doc'],
      ['src-ppt', 'e.ppt'],
      ['src-pptx', 'f.pptx'],
    ];
    for (const [, name] of files) {
      writeFileSync(join(rawDir, name), `binary-placeholder-${name}`, 'utf8');
    }

    // Subcase A: Full toolchain (pandoc + soffice + pdftotext)
    const idxA = join(dir, 'index-a.json');
    assert.equal((await runLedger(['init', idxA, '--source-root', 'raw'])).status, 0);
    for (const [id, name] of files) {
      assert.equal(
        (await runLedger(['register', idxA, '--id', id, '--path', name, '--provenance', 'source'])).status,
        0,
      );
    }

    const resA = await runLedger(['extract', idxA, '--stamp'], { env: makeEnvWithBin(fullBin) });
    assert.equal(resA.status, 0, `full office extract failed: ${resA.stderr} ${resA.stdout}`);
    assert.equal(resA.json?.extracted, 6);

    const docA = JSON.parse(readFileSync(idxA, 'utf8'));
    for (const id of ['src-docx', 'src-odt', 'src-rtf']) {
      const s = docA.sources.find((x) => x.source_id === id);
      assert.equal(s.audit_layer.method, 'pandoc-plain', `${id} must use pandoc-plain`);
      assert.equal(s.audit_layer.anchor_marks, '=== DOCUMENT ===');
      const txt = readFileSync(join(dir, s.audit_layer.path), 'utf8');
      assert.match(txt, /^=== DOCUMENT ===\nPandoc body for /);
      assert.match(txt, /Metric 88%\n$/);
    }
    for (const id of ['src-doc', 'src-ppt', 'src-pptx']) {
      const s = docA.sources.find((x) => x.source_id === id);
      assert.equal(s.audit_layer.method, 'soffice-pdf+pdftotext-layout', `${id} must use soffice + pdftotext`);
      assert.equal(s.audit_layer.anchor_marks, '=== PAGE n ===');
      const txt = readFileSync(join(dir, s.audit_layer.path), 'utf8');
      assert.match(txt, /^=== PAGE 1 ===\nSlide 1 \(converted:/);
      assert.match(txt, /\n\n=== PAGE 2 ===\nSlide 2 value 42\n$/);
    }
    // Verify pandoc was NEVER called for .doc / .ppt / .pptx
    const logLinesA = readFileSync(callLog, 'utf8').trim().split('\n');
    for (const badExt of ['d.doc', 'e.ppt', 'f.pptx']) {
      assert.equal(
        logLinesA.some((l) => l.startsWith('pandoc:') && l.includes(badExt)),
        false,
        `pandoc must NOT be invoked for ${badExt}`,
      );
    }

    // Subcase B: pandoc ABSENT -> .docx / .odt / .rtf fall back cleanly to soffice + pdftotext!
    const fallbackDir = join(dir, 'fallback-case');
    mkdirSync(fallbackDir, { recursive: true });
    const idxB = join(fallbackDir, 'source-index.json');
    assert.equal((await runLedger(['init', idxB, '--source-root', '../raw'])).status, 0);
    for (const [id, name] of [['src-docx', 'a.docx'], ['src-odt', 'b.odt'], ['src-rtf', 'c.rtf']]) {
      assert.equal(
        (await runLedger(['register', idxB, '--id', id, '--path', name, '--provenance', 'source'])).status,
        0,
      );
    }
    const resB = await runLedger(['extract', idxB, '--stamp'], { env: makeEnvWithBin(noPandocBin) });
    assert.equal(resB.status, 0, `fallback extract failed: ${resB.stderr} ${resB.stdout}`);
    assert.equal(resB.json?.extracted, 3);
    const docB = JSON.parse(readFileSync(idxB, 'utf8'));
    for (const id of ['src-docx', 'src-odt', 'src-rtf']) {
      const s = docB.sources.find((x) => x.source_id === id);
      assert.equal(s.audit_layer.method, 'soffice-pdf+pdftotext-layout', `${id} must fall back to soffice + pdftotext`);
      assert.equal(s.audit_layer.anchor_marks, '=== PAGE n ===');
      const txt = readFileSync(join(fallbackDir, s.audit_layer.path), 'utf8');
      assert.match(txt, /^=== PAGE 1 ===\nSlide 1 \(converted:/);
    }

    // Subcase C: Missing tools (empty PATH) -> clear actionable failure without mutating ledger
    const missingDir = join(dir, 'missing-tool-case');
    mkdirSync(missingDir, { recursive: true });
    const idxC = join(missingDir, 'source-index.json');
    assert.equal((await runLedger(['init', idxC, '--source-root', '../raw'])).status, 0);
    assert.equal(
      (await runLedger(['register', idxC, '--id', 'src-docx', '--path', 'a.docx', '--provenance', 'source'])).status,
      0,
    );
    const resC = await runLedger(['extract', idxC], { env: makeEnvWithBin(emptyBin) });
    assert.equal(resC.status, 1);
    assert.match(resC.stderr, /missing_extractor_tool/);
    assert.match(resC.stderr, /pandoc/);
    assert.match(resC.stderr, /soffice/);
    assert.equal(existsSync(join(missingDir, 'audit-sources')), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Slice 4: SHA-256 cache reuse skips unchanged companions without probing tools, and invalidates on origin/companion/derived_from mismatch or --force', async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'fc-extract-s4-')));
  const rawDir = join(dir, 'raw');
  const binDir = join(dir, 'bin');
  const emptyBin = join(dir, 'empty-bin');
  mkdirSync(rawDir, { recursive: true });
  mkdirSync(binDir, { recursive: true });
  mkdirSync(emptyBin, { recursive: true });

  const countFile = join(dir, 'calls.log');
  makeStubTool(binDir, 'pdftotext', `
echo "run" >> "${countFile}"
IFS= read -r BODY < "$2"
printf 'Extracted:%s\\f' "$BODY"
`);
  const env = makeEnvWithBin(binDir);
  const emptyEnv = makeEnvWithBin(emptyBin);

  const countCalls = () => (existsSync(countFile) ? readFileSync(countFile, 'utf8').trim().split('\n').filter(Boolean).length : 0);

  try {
    const pdfPath = join(rawDir, 'report.pdf');
    writeFileSync(pdfPath, 'PDF-V1-CONTENT', 'utf8');
    const idxPath = join(dir, 'source-index.json');
    assert.equal((await runLedger(['init', idxPath, '--source-root', 'raw'])).status, 0);
    assert.equal(
      (await runLedger(['register', idxPath, '--id', 'src-pdf', '--path', 'report.pdf', '--provenance', 'source'])).status,
      0,
    );

    // 1. Initial extract -> calls pdftotext once (without --stamp)
    const r1 = await runLedger(['extract', idxPath], { env });
    assert.equal(r1.status, 0, r1.stderr);
    assert.equal(r1.json?.extracted, 1);
    assert.equal(r1.json?.reused, 0);
    assert.equal(r1.json?.changed, true);
    assert.equal(r1.json?.index_sha256, null);
    assert.equal(countCalls(), 1);

    // 2. Second extract with EMPTY PATH and --stamp -> reuses cache without invoking pdftotext AND stamps!
    const r2 = await runLedger(['extract', idxPath, '--stamp'], { env: emptyEnv });
    assert.equal(r2.status, 0, `cache hit with empty PATH must succeed: ${r2.stderr}`);
    assert.equal(r2.json?.extracted, 0);
    assert.equal(r2.json?.reused, 1);
    assert.equal(r2.json?.changed, false);
    assert.match(r2.json?.index_sha256 || '', /^[a-f0-9]{64}$/);
    assert.equal(countCalls(), 1, 'cache hit must NOT invoke pdftotext');

    // 3. Third extract without --stamp on already-stamped cache hit -> preserves index_sha256
    const stampedSha = r2.json.index_sha256;
    const r3 = await runLedger(['extract', idxPath], { env: emptyEnv });
    assert.equal(r3.status, 0, r3.stderr);
    assert.equal(r3.json?.reused, 1);
    assert.equal(r3.json?.index_sha256, stampedSha);
    assert.equal(countCalls(), 1);

    // 4. --force ignores cache and re-extracts
    const rForce = await runLedger(['extract', idxPath, '--force', '--stamp'], { env });
    assert.equal(rForce.status, 0, rForce.stderr);
    assert.equal(rForce.json?.extracted, 1);
    assert.equal(rForce.json?.reused, 0);
    assert.equal(countCalls(), 2);

    // 5. Companion file tampered on disk -> cache miss -> re-extracts and heals companion
    const companionPath = join(dir, 'audit-sources', 'src-pdf.txt');
    writeFileSync(companionPath, '=== PAGE 1 ===\nTAMPERED\n', 'utf8');
    const rTamperComp = await runLedger(['extract', idxPath, '--stamp'], { env });
    assert.equal(rTamperComp.status, 0, rTamperComp.stderr);
    assert.equal(rTamperComp.json?.extracted, 1);
    assert.equal(rTamperComp.json?.reused, 0);
    assert.equal(countCalls(), 3);
    assert.equal(readFileSync(companionPath, 'utf8'), '=== PAGE 1 ===\nExtracted:PDF-V1-CONTENT\n');

    // 6. derived_from_sha256 !== origin.sha256 in ledger -> cache miss -> re-extracts
    const tamperedDoc = JSON.parse(readFileSync(idxPath, 'utf8'));
    tamperedDoc.sources[0].audit_layer.derived_from_sha256 = '0'.repeat(64);
    writeFileSync(idxPath, JSON.stringify(tamperedDoc, null, 2), 'utf8');
    const rDriftDerived = await runLedger(['extract', idxPath, '--stamp'], { env });
    assert.equal(rDriftDerived.status, 0, rDriftDerived.stderr);
    assert.equal(rDriftDerived.json?.extracted, 1);
    assert.equal(countCalls(), 4);

    // 7. Origin file updated on disk -> cache miss -> re-extracts and refreshes origin.sha256 + bytes + companion
    writeFileSync(pdfPath, 'PDF-V2-UPDATED-CONTENT', 'utf8');
    const rOriginUpdate = await runLedger(['extract', idxPath, '--stamp'], { env });
    assert.equal(rOriginUpdate.status, 0, rOriginUpdate.stderr);
    assert.equal(rOriginUpdate.json?.extracted, 1);
    assert.equal(countCalls(), 5);
    assert.equal(readFileSync(companionPath, 'utf8'), '=== PAGE 1 ===\nExtracted:PDF-V2-UPDATED-CONTENT\n');
    const afterUpdate = JSON.parse(readFileSync(idxPath, 'utf8'));
    assert.equal(afterUpdate.sources[0].origin.sha256, sha256(Buffer.from('PDF-V2-UPDATED-CONTENT', 'utf8')));
    assert.equal(afterUpdate.sources[0].audit_layer.derived_from_sha256, afterUpdate.sources[0].origin.sha256);
    assert.equal((await runLedger(['validate', idxPath, '--strict-files'])).status, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Slice 5: scanned/image-only PDF with empty text layer fails loudly with multimodal/audit_companion/Blind Spot guidance and preserves batch atomicity', async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'fc-extract-s5-')));
  const rawDir = join(dir, 'raw');
  const binDir = join(dir, 'bin');
  mkdirSync(rawDir, { recursive: true });
  mkdirSync(binDir, { recursive: true });

  makeStubTool(binDir, 'pdftotext', `
case "$2" in
  *scanned*)
    printf '   \\r\\n\\f   \\f'
    ;;
  *)
    printf 'Valid revenue 900\\f'
    ;;
esac
`);
  makeStubTool(binDir, 'soffice', `
OUTDIR=""
PREV=""
SRC=""
for arg in "$@"; do
  if [ "$PREV" = "--outdir" ]; then OUTDIR="$arg"; fi
  PREV="$arg"
  SRC="$arg"
done
BASE="\${SRC##*/}"
printf 'scanned-slide-pdf' > "$OUTDIR/\${BASE%.*}.pdf"
`);
  const env = makeEnvWithBin(binDir);

  try {
    writeFileSync(join(rawDir, 'good.pdf'), '%PDF-good', 'utf8');
    writeFileSync(join(rawDir, 'scanned.pdf'), '%PDF-scanned-images-only', 'utf8');
    writeFileSync(join(rawDir, 'scanned-deck.pptx'), 'PPTX-images-only', 'utf8');

    const idxPath = join(dir, 'source-index.json');
    assert.equal((await runLedger(['init', idxPath, '--source-root', 'raw'])).status, 0);
    assert.equal(
      (await runLedger(['register', idxPath, '--id', 'src-good', '--path', 'good.pdf', '--provenance', 'source'])).status,
      0,
    );
    assert.equal(
      (await runLedger(['register', idxPath, '--id', 'src-scanned', '--path', 'scanned.pdf', '--provenance', 'source', '--stamp'])).status,
      0,
    );

    const beforeRaw = readFileSync(idxPath, 'utf8');
    const res = await runLedger(['extract', idxPath, '--stamp'], { env });
    assert.equal(res.status, 1, `scanned PDF must fail with exit 1, got ${res.status}`);
    assert.match(res.stderr, /empty_text_layer/);
    assert.match(res.stderr, /多模态/);
    assert.match(res.stderr, /audit_companion/);
    assert.match(res.stderr, /Blind Spot|未读盲区/);

    // Batch atomicity: NO companion files written and ledger untouched!
    assert.equal(existsSync(join(dir, 'audit-sources', 'src-good.txt')), false, 'good.pdf companion must not be written when batch fails');
    assert.equal(existsSync(join(dir, 'audit-sources', 'src-scanned.txt')), false);
    assert.equal(readFileSync(idxPath, 'utf8'), beforeRaw, 'source-index.json must remain byte-for-byte unchanged on failure');

    // Image-only PPTX via soffice -> empty PDF text layer also fails with actionable guidance
    const pptIdx = join(dir, 'ppt-index.json');
    assert.equal((await runLedger(['init', pptIdx, '--source-root', 'raw'])).status, 0);
    assert.equal(
      (await runLedger(['register', pptIdx, '--id', 'src-slides', '--path', 'scanned-deck.pptx', '--provenance', 'source'])).status,
      0,
    );
    const pptRes = await runLedger(['extract', pptIdx], { env });
    assert.equal(pptRes.status, 1);
    assert.match(pptRes.stderr, /empty_text_layer/);
    assert.match(pptRes.stderr, /多模态/);
    assert.match(pptRes.stderr, /audit_companion/);
    assert.match(pptRes.stderr, /Blind Spot|未读盲区/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Slice 6: enforces safe source_id & audit-sources/ symlink containment, rejects bad provenance, and preserves meta, artifacts, verified_analysis, and blind_spots', async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'fc-extract-s6-')));
  const rawDir = join(dir, 'raw');
  const workDir = join(dir, 'work');
  const outsideDir = join(dir, 'outside');
  const binDir = join(dir, 'bin');
  mkdirSync(rawDir, { recursive: true });
  mkdirSync(workDir, { recursive: true });
  mkdirSync(outsideDir, { recursive: true });
  mkdirSync(binDir, { recursive: true });

  makeStubTool(binDir, 'pdftotext', `
IFS= read -r BODY < "$2"
printf 'Page text: %s\\f' "$BODY"
`);
  const env = makeEnvWithBin(binDir);

  try {
    writeFileSync(join(rawDir, 'one.pdf'), 'PDF-ONE', 'utf8');
    writeFileSync(join(rawDir, 'two.pdf'), 'PDF-TWO', 'utf8');
    writeFileSync(join(rawDir, 'base.md'), '# Base\n\n销量 500 台。\n', 'utf8');
    writeFileSync(join(workDir, 'appendix.txt'), 'appendix note\n', 'utf8');
    writeFileSync(join(workDir, 'metrics.json'), '{"sales":500}\n', 'utf8');

    // 1. Unsafe source_id in ledger -> rejected before creating audit-sources/ or escaping
    for (const badId of ['../evil', 'nested/id', 'src:colon', 'bad..id', '-lead']) {
      const badDir = join(dir, `bad-id-${badId.replace(/[^a-zA-Z0-9]/g, '_')}`);
      mkdirSync(badDir, { recursive: true });
      const badIdx = join(badDir, 'source-index.json');
      writeFileSync(badIdx, JSON.stringify({
        contract_version: 'source-index/4.0.0',
        source_root: '../raw',
        index_sha256: null,
        sources: [{
          source_id: badId,
          origin: { path: 'one.pdf', sha256: sha256(Buffer.from('PDF-ONE')), bytes: 7 },
          provenance: 'source',
          coverage: { status: 'full', read_scope: null, reason: null, impact_if_incomplete: null },
          audit_layer: { mode: 'source_file', path: null, sha256: null, derived_from_sha256: null, snapshot_sha256: null, method: null, anchor_marks: null },
        }],
        blind_spots: [],
      }, null, 2), 'utf8');

      const res = await runLedger(['extract', badIdx], { env });
      assert.equal(res.status, 2, `unsafe source_id=${badId} must exit 2, got ${res.status}`);
      assert.equal(existsSync(join(badDir, 'audit-sources')), false, `must not create audit-sources for ${badId}`);
      assert.equal(existsSync(join(dir, 'evil.txt')), false);
    }

    // 2. Symlinked audit-sources/ escaping outside indexDir -> rejected!
    {
      const symCase = join(dir, 'sym-dir-case');
      mkdirSync(symCase, { recursive: true });
      symlinkSync(outsideDir, join(symCase, 'audit-sources'));
      const symIdx = join(symCase, 'source-index.json');
      assert.equal((await runLedger(['init', symIdx, '--source-root', '../raw'])).status, 0);
      assert.equal(
        (await runLedger(['register', symIdx, '--id', 'src-one', '--path', 'one.pdf', '--provenance', 'source'])).status,
        0,
      );
      const res = await runLedger(['extract', symIdx], { env });
      assert.equal(res.status, 2, `symlinked audit-sources dir escape must fail with exit 2, got ${res.status}: ${res.stderr}`);
      assert.match(res.stderr, /path_containment_violation|越界|符号链接/);
      assert.equal(existsSync(join(outsideDir, 'src-one.txt')), false, 'must never write outside indexDir');
    }

    // 3. Symlinked audit-sources/src-one.txt pointing to outside file -> rejected!
    {
      const symFileCase = join(dir, 'sym-file-case');
      mkdirSync(join(symFileCase, 'audit-sources'), { recursive: true });
      const victimPath = join(outsideDir, 'victim.txt');
      writeFileSync(victimPath, 'DO-NOT-OVERWRITE', 'utf8');
      symlinkSync(victimPath, join(symFileCase, 'audit-sources', 'src-one.txt'));
      const symIdx = join(symFileCase, 'source-index.json');
      assert.equal((await runLedger(['init', symIdx, '--source-root', '../raw'])).status, 0);
      assert.equal(
        (await runLedger(['register', symIdx, '--id', 'src-one', '--path', 'one.pdf', '--provenance', 'source'])).status,
        0,
      );
      const res = await runLedger(['extract', symIdx], { env });
      assert.equal(res.status, 2, `symlinked companion file escape must fail with exit 2, got ${res.status}: ${res.stderr}`);
      assert.equal(readFileSync(victimPath, 'utf8'), 'DO-NOT-OVERWRITE');
    }

    // 4. Missing/invalid provenance on non-skipped entry -> rejected before writing files
    {
      const badProvDir = join(dir, 'bad-prov');
      mkdirSync(badProvDir, { recursive: true });
      const badProvIdx = join(badProvDir, 'source-index.json');
      writeFileSync(badProvIdx, JSON.stringify({
        contract_version: 'source-index/4.0.0',
        source_root: '../raw',
        index_sha256: null,
        sources: [{
          source_id: 'src-one',
          origin: { path: 'one.pdf', sha256: sha256(Buffer.from('PDF-ONE')), bytes: 7 },
          coverage: { status: 'full', read_scope: null, reason: null, impact_if_incomplete: null },
          audit_layer: { mode: 'source_file', path: null, sha256: null, derived_from_sha256: null, snapshot_sha256: null, method: null, anchor_marks: null },
        }],
        blind_spots: [],
      }, null, 2), 'utf8');
      const res = await runLedger(['extract', badProvIdx], { env });
      assert.equal(res.status, 2, `missing provenance must fail with exit 2, got ${res.status}`);
      assert.match(res.stderr, /provenance/);
      assert.equal(existsSync(join(badProvDir, 'audit-sources')), false);
    }

    // 5. Full preservation: meta, audit_layer.artifacts[], verified_analysis, unread/excluded, blind_spots, and --id selective extract
    const idxPath = join(dir, 'source-index.json');
    assert.equal((await runLedger(['init', idxPath, '--source-root', 'raw'])).status, 0);
    const regBatch = await runLedger(['register', idxPath, '--json-stdin', '--stamp', '--strict-files'], {
      stdin: JSON.stringify([
        {
          source_id: 'src-base',
          origin: { path: 'base.md' },
          provenance: 'source',
          meta: { kind: 'document', role: '原始底稿' },
        },
        {
          source_id: 'src-pdf-1',
          origin: { path: 'one.pdf' },
          provenance: 'source',
          coverage: {
            status: 'partial',
            read_scope: '第 1-10 页',
            reason: '附录未读',
            impact_if_incomplete: '分地区数据缺失',
          },
          audit_layer: {
            mode: 'source_file',
            artifacts: [{ path: 'work/appendix.txt', non_empty: true, role: 'appendix' }],
          },
          meta: { kind: 'report', role: '行业主研报', tags: ['Q4', 'retail'], nested: { owner: 'ivan' } },
          blind_spot: {
            gap_scope: '附录分地区表',
            reason: '附录未读',
            impact: '分地区数据缺失',
          },
        },
        {
          source_id: 'src-pdf-2',
          origin: { path: 'two.pdf' },
          provenance: 'source',
          meta: { kind: 'report', role: '竞品年报' },
        },
        {
          source_id: 'va-sales',
          origin: { path: 'base.md' },
          provenance: 'verified_derived',
          audit_layer: {
            mode: 'verified_analysis',
            method: 'planners-quanti-box/v4',
            artifacts: [{ path: 'work/metrics.json', role: 'metrics' }],
            derived_from_sources: ['src-base'],
            upstream_provenance: ['source'],
          },
          meta: { kind: 'analysis', role: '销量复算产物' },
        },
        {
          source_id: 'src-unread',
          origin: { path: 'missing.pdf' },
          coverage: { status: 'unread', reason: '尚未获取', impact_if_incomplete: '缺海外数据' },
          meta: { priority: 'low' },
        },
      ]),
    });
    assert.equal(regBatch.status, 0, `${regBatch.stderr} ${regBatch.stdout}`);
    assert.equal(
      (await runLedger([
        'blind-spot', idxPath,
        '--gap-scope', 'Q4 尚未结账', '--reason', '数据截止 Q3', '--impact', '不可外推全年', '--stamp',
      ])).status,
      0,
    );

    const beforeDoc = JSON.parse(readFileSync(idxPath, 'utf8'));
    const beforeVa = structuredClone(beforeDoc.sources.find((s) => s.source_id === 'va-sales'));
    const beforeBlindSpots = structuredClone(beforeDoc.blind_spots);
    const beforePdf1Artifacts = structuredClone(beforeDoc.sources.find((s) => s.source_id === 'src-pdf-1').audit_layer.artifacts);
    const beforePdf1Meta = structuredClone(beforeDoc.sources.find((s) => s.source_id === 'src-pdf-1').meta);

    // Selective extract --id src-pdf-1 ONLY
    const selRes = await runLedger(['extract', idxPath, '--id', 'src-pdf-1', '--stamp'], { env });
    assert.equal(selRes.status, 0, `${selRes.stderr} ${selRes.stdout}`);
    assert.equal(selRes.json?.extracted, 1);
    assert.equal(existsSync(join(dir, 'audit-sources', 'src-pdf-1.txt')), true);
    assert.equal(existsSync(join(dir, 'audit-sources', 'src-pdf-2.txt')), false, '--id must not extract unselected pdf');

    // Full extract now reuses src-pdf-1 and extracts src-pdf-2
    const fullRes = await runLedger(['extract', idxPath, '--stamp'], { env });
    assert.equal(fullRes.status, 0, `${fullRes.stderr} ${fullRes.stdout}`);
    assert.equal(fullRes.json?.extracted, 1);
    assert.equal(fullRes.json?.reused, 1);
    assert.equal(fullRes.json?.skipped, 3); // src-base, va-sales, src-unread

    const afterDoc = JSON.parse(readFileSync(idxPath, 'utf8'));
    const afterPdf1 = afterDoc.sources.find((s) => s.source_id === 'src-pdf-1');
    const afterVa = afterDoc.sources.find((s) => s.source_id === 'va-sales');
    const afterUnread = afterDoc.sources.find((s) => s.source_id === 'src-unread');

    assert.deepEqual(afterPdf1.meta, beforePdf1Meta, 'meta must be preserved intact');
    assert.deepEqual(afterPdf1.audit_layer.artifacts, beforePdf1Artifacts, 'audit_layer.artifacts must be preserved intact');
    assert.equal(afterPdf1.audit_layer.mode, 'audit_companion');
    assert.deepEqual(afterVa, beforeVa, 'verified_analysis entry must remain completely intact');
    assert.equal(afterUnread.coverage.status, 'unread');
    assert.deepEqual(afterUnread.meta, { priority: 'low' });
    assert.deepEqual(afterDoc.blind_spots, beforeBlindSpots, 'blind_spots must be preserved intact');

    // Strict validation must pass cleanly!
    const valRes = await runLedger(['validate', idxPath, '--strict-files']);
    assert.equal(valRes.status, 0, `${valRes.stdout} ${valRes.stderr}`);
    assert.equal(valRes.json?.valid, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

function buildMinimalPdf(pageTexts) {
  // Pure-JS valid PDF 1.4 generator with Helvetica font (zero external deps)
  const objects = [];
  const addObj = (body) => {
    objects.push(body);
    return objects.length;
  };
  const catalogId = addObj(''); // placeholder 1
  const pagesId = addObj(''); // placeholder 2
  const fontId = addObj('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>');
  const pageIds = [];

  for (const txt of pageTexts) {
    const escaped = String(txt).replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');
    const stream = escaped ? `BT /F1 12 Tf 72 720 Td (${escaped}) Tj ET\n` : '';
    const contentId = addObj(`<< /Length ${Buffer.byteLength(stream, 'utf8')} >>\nstream\n${stream}endstream`);
    const pageId = addObj(
      `<< /Type /Page /Parent ${pagesId} 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${fontId} 0 R >> >> /Contents ${contentId} 0 R >>`,
    );
    pageIds.push(pageId);
  }

  objects[catalogId - 1] = `<< /Type /Catalog /Pages ${pagesId} 0 R >>`;
  objects[pagesId - 1] = `<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(' ')}] /Count ${pageIds.length} >>`;

  let out = '%PDF-1.4\n';
  const offsets = [0];
  for (let i = 0; i < objects.length; i += 1) {
    offsets.push(Buffer.byteLength(out, 'utf8'));
    out += `${i + 1} 0 obj\n${objects[i]}\nendobj\n`;
  }
  const xrefOffset = Buffer.byteLength(out, 'utf8');
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i <= objects.length; i += 1) {
    out += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  }
  out += `trailer\n<< /Size ${objects.length + 1} /Root ${catalogId} 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
  return Buffer.from(out, 'utf8');
}

test('Slice 7a: extraction runs with bounded concurrency (default 4) and deterministic output ordering', async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'fc-extract-s7a-')));
  const rawDir = join(dir, 'raw');
  const binDir = join(dir, 'bin');
  const trackDir = join(dir, 'active');
  const concLog = join(dir, 'concurrency.log');
  mkdirSync(rawDir, { recursive: true });
  mkdirSync(binDir, { recursive: true });
  mkdirSync(trackDir, { recursive: true });

  const workerScript = join(dir, 'stub-pdftotext.mjs');
  writeFileSync(
    workerScript,
    `import { appendFileSync, readdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
const trackDir = ${JSON.stringify(trackDir)};
const logFile = ${JSON.stringify(concLog)};
const marker = join(trackDir, 'w-' + process.pid + '-' + Math.random().toString(36).slice(2));
writeFileSync(marker, '1');
const active = readdirSync(trackDir).length;
appendFileSync(logFile, active + '\\n');
setTimeout(() => {
  try { unlinkSync(marker); } catch {}
  process.stdout.write('Doc ' + basename(process.argv[2]) + ' value 100\\f');
}, 90);
`,
    'utf8',
  );
  makeStubTool(binDir, 'pdftotext', `exec "${process.execPath}" "${workerScript}" "$2"`);
  const env = makeEnvWithBin(binDir);

  try {
    const idxPath = join(dir, 'source-index.json');
    assert.equal((await runLedger(['init', idxPath, '--source-root', 'raw'])).status, 0);
    const entries = [];
    for (let i = 1; i <= 8; i += 1) {
      const name = `doc-${i}.pdf`;
      writeFileSync(join(rawDir, name), `PDF-${i}`, 'utf8');
      entries.push({
        source_id: `src-pdf-${i}`,
        origin: { path: name },
        provenance: 'source',
      });
    }
    assert.equal(
      (await runLedger(['register', idxPath, '--json-stdin'], { stdin: JSON.stringify(entries) })).status,
      0,
    );

    const res = await runLedger(['extract', idxPath, '--stamp'], { env });
    assert.equal(res.status, 0, `${res.stderr} ${res.stdout}`);
    assert.equal(res.json?.extracted, 8);
    assert.deepEqual(
      res.json.items.map((x) => x.source_id),
      entries.map((e) => e.source_id),
      'items[] order must deterministically match doc.sources order',
    );

    const counts = readFileSync(concLog, 'utf8').trim().split('\n').map((n) => Number.parseInt(n, 10));
    const maxObserved = Math.max(...counts);
    assert.ok(maxObserved >= 2, `expected parallel extraction (>= 2 concurrent workers), observed max=${maxObserved}`);
    assert.ok(maxObserved <= 4, `expected bounded concurrency (<= 4 workers), observed max=${maxObserved}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Slice 7b: real OS pdftotext integration on valid multi-page PDF and image-only/empty-text PDF (when installed)', async (t) => {
  const probe = spawnSync('pdftotext', ['-v'], { encoding: 'utf8' });
  if (probe.error && probe.error.code === 'ENOENT') {
    t.skip('pdftotext not installed on host');
    return;
  }

  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'fc-extract-s7b-')));
  const rawDir = join(dir, 'raw');
  mkdirSync(rawDir, { recursive: true });

  try {
    writeFileSync(join(rawDir, 'real.pdf'), buildMinimalPdf(['Page One Revenue 1234', 'Page Two Margin 56%']));
    writeFileSync(join(rawDir, 'blank.pdf'), buildMinimalPdf(['']));

    const idxPath = join(dir, 'source-index.json');
    assert.equal((await runLedger(['init', idxPath, '--source-root', 'raw'])).status, 0);
    assert.equal(
      (await runLedger(['register', idxPath, '--id', 'src-real', '--path', 'real.pdf', '--provenance', 'source'])).status,
      0,
    );

    const res = await runLedger(['extract', idxPath, '--stamp']);
    assert.equal(res.status, 0, `${res.stderr} ${res.stdout}`);
    assert.equal(res.json?.extracted, 1);
    const txt = readFileSync(join(dir, 'audit-sources', 'src-real.txt'), 'utf8');
    assert.match(txt, /^=== PAGE 1 ===\n[\s\S]*Page One Revenue 1234/);
    assert.match(txt, /=== PAGE 2 ===\n[\s\S]*Page Two Margin 56%/);
    assert.equal((await runLedger(['validate', idxPath, '--strict-files'])).status, 0);

    const blankIdx = join(dir, 'blank-index.json');
    assert.equal((await runLedger(['init', blankIdx, '--source-root', 'raw'])).status, 0);
    assert.equal(
      (await runLedger(['register', blankIdx, '--id', 'src-blank', '--path', 'blank.pdf', '--provenance', 'source'])).status,
      0,
    );
    const blankRes = await runLedger(['extract', blankIdx]);
    assert.equal(blankRes.status, 1);
    assert.match(blankRes.stderr, /empty_text_layer/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Slice 7c: 100% CLI-vs-ESM API parity across ledger extract success, cache hit, --force, --id, --stamp, and failures', async () => {
  const cliDir = realpathSync(mkdtempSync(join(tmpdir(), 'fc-extract-par-cli-')));
  const esmDir = realpathSync(mkdtempSync(join(tmpdir(), 'fc-extract-par-esm-')));
  const binDir = realpathSync(mkdtempSync(join(tmpdir(), 'fc-extract-par-bin-')));
  const emptyBin = join(binDir, 'empty');
  mkdirSync(emptyBin, { recursive: true });

  makeStubTool(binDir, 'pdftotext', `
case "$2" in
  *empty*)
    printf '  \\f'
    ;;
  *)
    IFS= read -r BODY < "$2"
    printf 'P1 %s\\fP2 99\\f' "$BODY"
    ;;
esac
`);
  makeStubTool(binDir, 'pandoc', `
IFS= read -r BODY < "$1"
printf 'Docx %s\\n' "$BODY"
`);
  makeStubTool(binDir, 'soffice', `
OUTDIR=""
PREV=""
SRC=""
for arg in "$@"; do
  if [ "$PREV" = "--outdir" ]; then OUTDIR="$arg"; fi
  PREV="$arg"
  SRC="$arg"
done
BASE="\${SRC##*/}"
printf 'Soffice %s' "$BASE" > "$OUTDIR/\${BASE%.*}.pdf"
`);

  const toolEnv = makeEnvWithBin(binDir);
  const emptyEnv = makeEnvWithBin(emptyBin);

  const normalize = (text) => String(text ?? '').replaceAll(cliDir, '<DIR>').replaceAll(esmDir, '<DIR>');

  const setupDir = async (baseDir) => {
    mkdirSync(join(baseDir, 'raw'), { recursive: true });
    writeFileSync(join(baseDir, 'raw', 'r.pdf'), 'PDF-ALPHA', 'utf8');
    writeFileSync(join(baseDir, 'raw', 'd.docx'), 'DOCX-BETA', 'utf8');
    writeFileSync(join(baseDir, 'raw', 'p.pptx'), 'PPTX-GAMMA', 'utf8');
    writeFileSync(join(baseDir, 'raw', 'empty.pdf'), 'EMPTY-PDF', 'utf8');
    writeFileSync(join(baseDir, 'raw', 'note.md'), '# Note\n100\n', 'utf8');

    const idx = join(baseDir, 'source-index.json');
    assert.equal((await runLedger(['init', idx, '--source-root', 'raw'])).status, 0);
    assert.equal(
      (await runLedger(['register', idx, '--json-stdin', '--stamp'], {
        stdin: JSON.stringify([
          { source_id: 'src-pdf', origin: { path: 'r.pdf' }, provenance: 'source', meta: { tag: 'pdf' } },
          { source_id: 'src-docx', origin: { path: 'd.docx' }, provenance: 'source', meta: { tag: 'docx' } },
          { source_id: 'src-pptx', origin: { path: 'p.pptx' }, provenance: 'source' },
          { source_id: 'src-md', origin: { path: 'note.md' }, provenance: 'source' },
          { source_id: 'src-unread', origin: { path: 'x.pdf' }, coverage: { status: 'unread', reason: '未读', impact_if_incomplete: '缺' } },
        ]),
      })).status,
      0,
    );

    const scanIdx = join(baseDir, 'scanned-index.json');
    assert.equal((await runLedger(['init', scanIdx, '--source-root', 'raw'])).status, 0);
    assert.equal(
      (await runLedger(['register', scanIdx, '--id', 'src-empty', '--path', 'empty.pdf', '--provenance', 'source'])).status,
      0,
    );

    writeFileSync(
      join(baseDir, 'legacy-index.json'),
      JSON.stringify({ contract_version: 'source-index/3.0.0', source_root: 'raw', sources: [], blind_spots: [] }),
      'utf8',
    );
  };

  try {
    await setupDir(cliDir);
    await setupDir(esmDir);

    const assertParity = async (label, argv, { env = toolEnv, useCwd = true, esmFn = runFactCheck, esmArgv = argv } = {}) => {
      const cliArgv = argv.map((a) => a.replaceAll('<DIR>', cliDir));
      const apiArgv = esmArgv.map((a) => a.replaceAll('<DIR>', esmDir));
      const cliRes = runCli(cliArgv, { ...(useCwd ? { cwd: cliDir } : {}), env });
      const apiRes = await esmFn(apiArgv, { ...(useCwd ? { cwd: esmDir } : {}), env });

      assert.equal(apiRes.status, cliRes.status, `${label}: status mismatch esm=${apiRes.status} cli=${cliRes.status}\nesm=${apiRes.stderr}\ncli=${cliRes.stderr}`);
      assert.equal(normalize(apiRes.stdout), normalize(cliRes.stdout), `${label}: stdout mismatch`);
      assert.equal(normalize(apiRes.stderr), normalize(cliRes.stderr), `${label}: stderr mismatch`);
      assert.deepEqual(
        apiRes.json === null ? null : JSON.parse(normalize(JSON.stringify(apiRes.json))),
        cliRes.json === null ? null : JSON.parse(normalize(JSON.stringify(cliRes.json))),
        `${label}: json mismatch`,
      );
    };

    await assertParity('extract --help', ['ledger', 'extract', '--help'], { env: emptyEnv, useCwd: false });
    await assertParity(
      'extract full --stamp',
      ['ledger', 'extract', 'source-index.json', '--stamp'],
      { esmFn: runLedger, esmArgv: ['extract', 'source-index.json', '--stamp'] },
    );
    await assertParity(
      'extract cache hit with empty PATH',
      ['ledger', 'extract', 'source-index.json'],
      { env: emptyEnv, esmFn: runLedger, esmArgv: ['extract', 'source-index.json'] },
    );
    await assertParity(
      'extract --id --force --stamp',
      ['ledger', 'extract', 'source-index.json', '--id', 'src-pdf', '--force', '--stamp'],
      { esmFn: runLedger, esmArgv: ['extract', 'source-index.json', '--id', 'src-pdf', '--force', '--stamp'] },
    );
    await assertParity('extract scanned empty text layer', ['ledger', 'extract', 'scanned-index.json']);
    await assertParity('extract legacy v3 rejection', ['ledger', 'extract', 'legacy-index.json'], { env: emptyEnv });

    // On-disk bytes MUST be 100% identical between CLI and ESM runs!
    assert.equal(
      readFileSync(join(esmDir, 'source-index.json'), 'utf8'),
      readFileSync(join(cliDir, 'source-index.json'), 'utf8'),
      'source-index.json bytes must be 100% identical between CLI and ESM',
    );
    for (const f of ['src-pdf.txt', 'src-docx.txt', 'src-pptx.txt']) {
      assert.equal(
        readFileSync(join(esmDir, 'audit-sources', f), 'utf8'),
        readFileSync(join(cliDir, 'audit-sources', f), 'utf8'),
        `audit-sources/${f} bytes must be 100% identical between CLI and ESM`,
      );
    }
  } finally {
    rmSync(cliDir, { recursive: true, force: true });
    rmSync(esmDir, { recursive: true, force: true });
    rmSync(binDir, { recursive: true, force: true });
  }
});

test('Slice 7d: concurrent ledger extract invocations on same source-index.json serialize cleanly under file lock with zero lost updates', async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'fc-extract-s7d-')));
  const rawDir = join(dir, 'raw');
  const binDir = join(dir, 'bin');
  mkdirSync(rawDir, { recursive: true });
  mkdirSync(binDir, { recursive: true });

  makeStubTool(binDir, 'pdftotext', `
IFS= read -r BODY < "$2"
printf 'Concurrent %s\\f' "$BODY"
`);
  const env = makeEnvWithBin(binDir);

  try {
    writeFileSync(join(rawDir, 'a.pdf'), 'DOC-A', 'utf8');
    writeFileSync(join(rawDir, 'b.pdf'), 'DOC-B', 'utf8');
    writeFileSync(join(rawDir, 'c.pdf'), 'DOC-C', 'utf8');
    const idxPath = join(dir, 'source-index.json');
    assert.equal((await runLedger(['init', idxPath, '--source-root', 'raw'])).status, 0);
    assert.equal(
      (await runLedger(['register', idxPath, '--json-stdin', '--stamp'], {
        stdin: JSON.stringify([
          { source_id: 'src-a', origin: { path: 'a.pdf' }, provenance: 'source', meta: { idx: 1 } },
          { source_id: 'src-b', origin: { path: 'b.pdf' }, provenance: 'source', meta: { idx: 2 } },
          { source_id: 'src-c', origin: { path: 'c.pdf' }, provenance: 'source', meta: { idx: 3 } },
        ]),
      })).status,
      0,
    );

    const [ra, rb, rc] = await Promise.all([
      runLedger(['extract', idxPath, '--id', 'src-a', '--stamp'], { env }),
      runLedger(['extract', idxPath, '--id', 'src-b', '--stamp'], { env }),
      runLedger(['extract', idxPath, '--id', 'src-c', '--stamp'], { env }),
    ]);
    assert.equal(ra.status, 0, ra.stderr);
    assert.equal(rb.status, 0, rb.stderr);
    assert.equal(rc.status, 0, rc.stderr);

    const finalDoc = JSON.parse(readFileSync(idxPath, 'utf8'));
    for (const id of ['src-a', 'src-b', 'src-c']) {
      const s = finalDoc.sources.find((x) => x.source_id === id);
      assert.equal(s.audit_layer.mode, 'audit_companion', `${id} update must not be lost under concurrent extract`);
      assert.equal(existsSync(join(dir, s.audit_layer.path)), true);
    }
    const val = await runLedger(['validate', idxPath, '--strict-files']);
    assert.equal(val.status, 0, `${val.stdout} ${val.stderr}`);
    assert.equal(val.json?.valid, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
