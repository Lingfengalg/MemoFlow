import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Builds a minimal, standards-compliant PDF 1.4 binary from an ordered list of PDF object bodies.
 */
function buildPdf(objects, rootObjNum) {
  const chunks = [];
  const offsets = [0];
  let cursor = 0;

  const push = (strOrBuf) => {
    const buf = typeof strOrBuf === 'string' ? Buffer.from(strOrBuf, 'latin1') : strOrBuf;
    chunks.push(buf);
    cursor += buf.length;
  };

  push('%PDF-1.4\n%\xE2\xE3\xCF\xD3\n');
  for (let i = 0; i < objects.length; i++) {
    offsets.push(cursor);
    push(`${i + 1} 0 obj\n`);
    push(objects[i]);
    push('\nendobj\n');
  }

  const xrefOffset = cursor;
  push(`xref\n0 ${objects.length + 1}\n`);
  push('0000000000 65535 f \n');
  for (let i = 1; i <= objects.length; i++) {
    push(`${String(offsets[i]).padStart(10, '0')} 00000 n \n`);
  }
  push(`trailer\n<< /Size ${objects.length + 1} /Root ${rootObjNum} 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`);
  return Buffer.concat(chunks);
}

// Fixture 1: 2-page selectable text PDF with real Outlines (Bookmarks)
function makeBookmarkedTextPdf() {
  const page1Stream =
    'BT /F1 18 Tf 72 720 Td (MemoFlow Chapter 1: C Pointers and Array Decay) Tj 0 -28 Td /F1 12 Tf (Array names do not decay inside sizeof or address-of operator.) Tj ET';
  const page2Stream =
    'BT /F1 18 Tf 72 720 Td (MemoFlow Chapter 2: Linear Algebra Invertible Matrix) Tj 0 -28 Td /F1 12 Tf (A square matrix A is invertible iff det(A) != 0 and rank(A) = n.) Tj ET';

  const objects = [
    // 1: Catalog
    '<< /Type /Catalog /Pages 2 0 R /Outlines 7 0 R /PageMode /UseOutlines >>',
    // 2: Pages
    '<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>',
    // 3: Page 1
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 5 0 R >> >> /Contents 6 0 R >>',
    // 4: Page 2
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 5 0 R >> >> /Contents 10 0 R >>',
    // 5: Standard Type1 Helvetica font
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    // 6: Page 1 content stream
    `<< /Length ${Buffer.byteLength(page1Stream, 'latin1')} >>\nstream\n${page1Stream}\nendstream`,
    // 7: Outlines root
    '<< /Type /Outlines /First 8 0 R /Last 9 0 R /Count 2 >>',
    // 8: Bookmark 1 -> Page 1
    '<< /Title (Chapter 1: C Pointers) /Parent 7 0 R /Next 9 0 R /Dest [3 0 R /XYZ 0 792 0] >>',
    // 9: Bookmark 2 -> Page 2
    '<< /Title (Chapter 2: Invertible Matrix) /Parent 7 0 R /Prev 8 0 R /Dest [4 0 R /XYZ 0 792 0] >>',
    // 10: Page 2 content stream
    `<< /Length ${Buffer.byteLength(page2Stream, 'latin1')} >>\nstream\n${page2Stream}\nendstream`,
  ];

  return buildPdf(objects, 1);
}

// Fixture 2: Unbookmarked, rotated (90 deg), non-zero CropBox, image-only (scanned) formula page
function makeRotatedScanFormulaPdf() {
  // 16x16 synthetic grayscale checkerboard-like raster image (zero text layer!)
  const width = 16;
  const height = 16;
  const pixels = Buffer.alloc(width * height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      // Draw a distinct geometric marker inside the scan image
      const border = x === 0 || y === 0 || x === width - 1 || y === height - 1;
      const diag = x === y || x + y === width - 1;
      pixels[y * width + x] = border || diag ? 20 : 240;
    }
  }
  const imgObj = Buffer.concat([
    Buffer.from(
      `<< /Type /XObject /Subtype /Image /Width ${width} /Height ${height} /ColorSpace /DeviceGray /BitsPerComponent 8 /Length ${pixels.length} >>\nstream\n`,
      'latin1',
    ),
    pixels,
    Buffer.from('\nendstream', 'latin1'),
  ]);

  const drawStream = 'q 240 0 0 240 160 280 cm /Im0 Do Q';
  const objects = [
    // 1: Catalog (intentionally NO /Outlines)
    '<< /Type /Catalog /Pages 2 0 R >>',
    // 2: Pages
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    // 3: Rotated Page with offset CropBox
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /CropBox [36 36 559 756] /Rotate 90 /Resources << /XObject << /Im0 4 0 R >> >> /Contents 5 0 R >>',
    // 4: Raster Image XObject (no text operators anywhere)
    imgObj,
    // 5: Page content drawing only the raster image
    `<< /Length ${Buffer.byteLength(drawStream, 'latin1')} >>\nstream\n${drawStream}\nendstream`,
  ];

  return buildPdf(objects, 1);
}

const here = dirname(fileURLToPath(import.meta.url));
const f1 = makeBookmarkedTextPdf();
const f2 = makeRotatedScanFormulaPdf();

const p1 = resolve(here, 'sample-bookmarked-text.pdf');
const p2 = resolve(here, 'sample-rotated-scan-formula.pdf');
writeFileSync(p1, f1);
writeFileSync(p2, f2);

const sha = (buf) => createHash('sha256').update(buf).digest('hex');
console.log(
  JSON.stringify(
    {
      'sample-bookmarked-text.pdf': { bytes: f1.length, sha256: sha(f1) },
      'sample-rotated-scan-formula.pdf': { bytes: f2.length, sha256: sha(f2) },
    },
    null,
    2,
  ),
);
