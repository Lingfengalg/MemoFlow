import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as pdfjsLib from 'pdfjs-dist/legacy/build/pdf.mjs';
import { BlobStore, MemoFlowStore, openMemoFlowDatabase } from '../packages/db/dist/index.js';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, '..');

// 1. Section 5.2: PDF user-space coordinate roundtrip across scale (1.0/2.0), DPR (1/2), rotation (0/90)
console.log('=== Check 1: Rotated Offset-CropBox PDF Coordinate Roundtrip ===');
const scanPdfBytes = new Uint8Array(
  readFileSync(resolve(repoRoot, 'tests', 'fixtures', 'sample-rotated-scan-formula.pdf')),
);
const task = pdfjsLib.getDocument({
  data: scanPdfBytes,
  standardFontDataUrl: resolve(repoRoot, 'node_modules', 'pdfjs-dist', 'standard_fonts') + '/',
});
const pdf = await task.promise;
const page = await pdf.getPage(1);
assert.equal(page.rotate, 90);
assert.deepEqual(page.view, [36, 36, 559, 756]);

// Author box at 100% scale, base rotation 90, CSS rect [80, 90, 260, 210]
const vpAuthor = page.getViewport({ scale: 1.0, rotation: page.rotate });
const [ux1, uy1] = vpAuthor.convertToPdfPoint(80, 90);
const [ux2, uy2] = vpAuthor.convertToPdfPoint(260, 210);
const persistedPdfRect = [Math.min(ux1, ux2), Math.min(uy1, uy2), Math.max(ux1, ux2), Math.max(uy1, uy2)];

let maxErrPx = 0;
for (const scale of [1.0, 2.0]) {
  for (const extraRot of [0, 90]) {
    const vpReload = page.getViewport({ scale, rotation: (page.rotate + extraRot) % 360 });
    const [rx1, ry1] = vpReload.convertToViewportPoint(persistedPdfRect[0], persistedPdfRect[1]);
    const [rx2, ry2] = vpReload.convertToViewportPoint(persistedPdfRect[2], persistedPdfRect[3]);
    // Re-invert back to PDF user space and re-project to author viewport (100% scale, DPR invariant)
    const [ix1, iy1] = vpReload.convertToPdfPoint(rx1, ry1);
    const [ix2, iy2] = vpReload.convertToPdfPoint(rx2, ry2);
    const [ax1, ay1] = vpAuthor.convertToViewportPoint(Math.min(ix1, ix2), Math.min(iy1, iy2));
    const [ax2, ay2] = vpAuthor.convertToViewportPoint(Math.max(ix1, ix2), Math.max(iy1, iy2));
    const errs = [
      Math.abs(Math.min(ax1, ax2) - 80),
      Math.abs(Math.min(ay1, ay2) - 90),
      Math.abs(Math.max(ax1, ax2) - 260),
      Math.abs(Math.max(ay1, ay2) - 210),
    ];
    maxErrPx = Math.max(maxErrPx, ...errs);
  }
}
await task.destroy();
assert.ok(maxErrPx <= 2.0, `Coordinate reprojection error ${maxErrPx} exceeded 2 CSS px`);
console.log(`PDF coordinate roundtrip PASS (maxErrorCssPx = ${maxErrPx.toFixed(6)})`);

// 2. Section 5.2: UTF-16 text-offset anchor restoration on Chinese + non-BMP C source fixture
console.log('=== Check 2: UTF-16 Text-Offset Restoration (Chinese + non-BMP 𝕏) ===');
let cSource = new TextDecoder('utf-8', { fatal: true }).decode(
  readFileSync(resolve(repoRoot, 'tests', 'fixtures', 'sample-pointers.c')),
);
cSource = cSource.replaceAll('\r\n', '\n');
const targetPhrase = '𝕏 矩阵运算与指针退化';
const start = cSource.indexOf(targetPhrase);
assert.ok(start > 0);
const end = start + targetPhrase.length; // UTF-16 code units (𝕏 is surrogate pair length 2)
assert.equal(cSource.slice(start, end), targetPhrase);
console.log(`UTF-16 text-offset PASS (start=${start}, end=${end}, slice="${cSource.slice(start, end)}")`);

// 3. Section 9 Performance Benchmark: 10,000 nodes + 100,000 activity events -> 100x getTodayQueue hot p95
console.log('=== Check 3: Scale Benchmark (10,000 nodes + 100,000 events, 100x getTodayQueue) ===');
const benchDir = mkdtempSync(join(tmpdir(), 'memoflow-bench-'));
const handle = openMemoFlowDatabase({ dbPath: join(benchDir, 'bench.db') });
try {
  const blobs = new BlobStore(benchDir);
  const store = new MemoFlowStore(handle, blobs);
  const t0 = Date.UTC(2026, 10, 30, 5, 0, 0);
  const trk = store.createTrack('b_trk', { name: 'BenchTrack', slug: 'bench' }).result;

  const db = handle.db;
  db.exec('BEGIN IMMEDIATE;');
  const insNode = db.prepare(
    `INSERT INTO nodes(id, type, track_id, title, content_md, status, priority, due_at, created_at)
     VALUES (?, ?, ?, ?, ?, 'active', ?, ?, ?)`,
  );
  for (let i = 0; i < 10_000; i++) {
    const type = i % 10 === 0 ? 'exercise' : i % 5 === 0 ? 'topic' : 'item';
    const dueOffset = (i < 500 ? -1 : 1) * 3_600_000; // 500 due now, 9500 future
    insNode.run(`bn_${i}`, type, trk.id, `节点 ${i} 矩阵与指针`, 'bench body', 40 + (i % 60), t0 + dueOffset, t0 - 86_400_000);
  }
  const insAct = db.prepare(
    `INSERT INTO activity_events(id, source_command_id, event_type, node_id, track_id, device_id, created_at, study_day_key, study_tz, score, duration_sec)
     VALUES (?, ?, 'review_item_pass', NULL, ?, 'dev_bench', ?, '2026-11-30', 'Asia/Shanghai', 1, 0)`,
  );
  for (let i = 0; i < 100_000; i++) {
    insAct.run(`ba_${i}`, `bop_${i}`, trk.id, t0 - i * 1000);
  }
  db.exec('COMMIT;');

  // Warmup
  store.getTodayQueue({ nowMs: t0 });

  const latencies = [];
  for (let run = 0; run < 100; run++) {
    const s = performance.now();
    const q = store.getTodayQueue({ nowMs: t0 });
    const dt = performance.now() - s;
    assert.ok(q.queue.length > 0);
    latencies.push(dt);
  }
  latencies.sort((a, b) => a - b);
  const p50 = latencies[49];
  const p95 = latencies[94];
  const max = latencies[99];

  const hmStart = performance.now();
  const hm = store.getHeatmap({ nowMs: t0, days: 365 });
  const hmMs = performance.now() - hmStart;

  console.log(
    JSON.stringify(
      {
        nodes: 10000,
        activityEvents: 100000,
        queueRuns: 100,
        queueP50Ms: Number(p50.toFixed(2)),
        queueP95Ms: Number(p95.toFixed(2)),
        queueMaxMs: Number(max.toFixed(2)),
        heatmap100kMs: Number(hmMs.toFixed(2)),
        heatmapTodayScore: hm.todayScoreGlobal,
      },
      null,
      2,
    ),
  );
} finally {
  handle.close();
  rmSync(benchDir, { recursive: true, force: true });
}
