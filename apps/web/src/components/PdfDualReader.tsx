import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import * as pdfjsLib from 'pdfjs-dist';
import pdfWorkerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import {
  BookMarked,
  ChevronLeft,
  ChevronRight,
  Copy,
  Crop,
  FileCode2,
  Highlighter,
  Layers,
  MessageSquarePlus,
  RotateCw,
  Scissors,
  Sparkles,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import { memoApi, newOpId } from '../lib/api';
import type { ChapterItem, DocumentItem, ReadingAnchorItem, TrackItem } from '../lib/types';
import { MarkdownMath } from './MarkdownMath';

pdfjsLib.GlobalWorkerOptions.workerSrc = pdfWorkerUrl;

interface PdfDualReaderProps {
  document: DocumentItem;
  tracks: TrackItem[];
  chapters: ChapterItem[];
  initialPage?: number;
  highlightAnchorId?: string | null;
  onDataChanged: () => void;
  onToast: (msg: string) => void;
}

interface OutlineCandidate {
  title: string;
  pageStart: number;
  pageEnd: number;
  selected: boolean;
}

interface PdfTextSpan {
  str: string;
  left: number;
  top: number;
  fontSize: number;
  width: number;
}

interface ActiveSelectionDraft {
  mode: 'text' | 'box';
  pageNumber: number | null;
  selectedText: string;
  surroundingText: string;
  rect: unknown;
  cropPngBase64: string | null;
}

interface PdfUserRectPayload {
  v: 1;
  space: 'pdf-user';
  rects: Array<[number, number, number, number]>;
}

function isEditableTarget(el: EventTarget | null): boolean {
  if (!(el instanceof HTMLElement)) return false;
  const tag = el.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || el.isContentEditable;
}

export function PdfDualReader({
  document: doc,
  tracks,
  chapters,
  initialPage,
  highlightAnchorId,
  onDataChanged,
  onToast,
}: PdfDualReaderProps) {
  const isPdf = doc.file_ext === 'pdf';
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);

  // PDF state
  const pdfDocRef = useRef<pdfjsLib.PDFDocumentProxy | null>(null);
  const viewportRef = useRef<pdfjsLib.PageViewport | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const pageBoxRef = useRef<HTMLDivElement | null>(null);

  const [numPages, setNumPages] = useState<number>(doc.total_pages || 1);
  const [pageNum, setPageNum] = useState<number>(initialPage ?? doc.last_page ?? 1);
  const [scale, setScale] = useState<number>(1.25);
  const [rotation, setRotation] = useState<number>(0);
  const [boxMode, setBoxMode] = useState<boolean>(false);
  const [hasTextLayer, setHasTextLayer] = useState<boolean>(true);
  const [textSpans, setTextSpans] = useState<PdfTextSpan[]>([]);
  const [viewportDims, setViewportDims] = useState<{ w: number; h: number }>({ w: 0, h: 0 });
  const [outlineCandidates, setOutlineCandidates] = useState<OutlineCandidate[]>([]);
  const [showTocModal, setShowTocModal] = useState(false);

  // Non-PDF text/source state
  const [plainText, setPlainText] = useState<string>('');
  const [mdRenderMode, setMdRenderMode] = useState<'rendered' | 'source'>('rendered');
  const sourcePreRef = useRef<HTMLPreElement | null>(null);

  // Dragging box state (CSS px relative to page container)
  const [dragStart, setDragStart] = useState<{ x: number; y: number } | null>(null);
  const [dragCurrent, setDragCurrent] = useState<{ x: number; y: number } | null>(null);

  // Saved anchors for this doc/page & current pending selection
  const [anchors, setAnchors] = useState<ReadingAnchorItem[]>([]);
  const [cropPreviews, setCropPreviews] = useState<Record<string, string>>({});
  const [selection, setSelection] = useState<ActiveSelectionDraft | null>(null);

  // Modals for Alt+X (Extract Topic), Alt+Z (Create Item), Alt+Q (Authorize Companion Anchor)
  const [actionModal, setActionModal] = useState<'extract' | 'card' | 'companion' | null>(null);
  const [modalTitle, setModalTitle] = useState('');
  const [modalContent, setModalContent] = useState('');
  const [modalAnswer, setModalAnswer] = useState('');
  const [modalQuestion, setModalQuestion] = useState('');
  const [modalTrackId, setModalTrackId] = useState<string>(doc.track_id ?? tracks[0]?.id ?? '');
  const [modalChapterId, setModalChapterId] = useState<string>('');
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    if (!modalTrackId && tracks[0]) {
      setModalTrackId(tracks[0].id);
    }
  }, [tracks, modalTrackId]);

  const loadAnchors = useCallback(async () => {
    try {
      const res = await memoApi.listAnchors(doc.id, isPdf ? pageNum : undefined);
      setAnchors(res.anchors);
      // Fetch crop PNG previews lazily for anchors on this page
      for (const a of res.anchors) {
        if (a.crop_blob_sha256 && !cropPreviews[a.crop_blob_sha256]) {
          const sha = a.crop_blob_sha256;
          void memoApi
            .fetchBlobBase64(sha)
            .then((b64) => setCropPreviews((prev) => ({ ...prev, [sha]: `data:image/png;base64,${b64}` })))
            .catch(() => {});
        }
      }
    } catch {
      // ignore non-fatal
    }
  }, [doc.id, isPdf, pageNum]);

  useEffect(() => {
    void loadAnchors();
  }, [loadAnchors]);

  // Load document bytes from Rust zero-copy IPC
  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setLoadError(null);
    pdfDocRef.current = null;

    void (async () => {
      try {
        const bytes = await memoApi.fetchDocumentBytes(doc.id);
        if (cancelled) return;

        if (!isPdf) {
          let decoded = new TextDecoder('utf-8', { fatal: false }).decode(bytes);
          if (decoded.charCodeAt(0) === 0xfeff) decoded = decoded.slice(1);
          decoded = decoded.replaceAll('\r\n', '\n').replaceAll('\r', '\n');
          setPlainText(decoded);
          setLoading(false);
          return;
        }

        const loadingTask = pdfjsLib.getDocument({
          data: bytes,
          standardFontDataUrl: '/pdfjs-standard-fonts/',
        });
        const pdf = await loadingTask.promise;
        if (cancelled) {
          void loadingTask.destroy();
          return;
        }
        pdfDocRef.current = pdf;
        setNumPages(pdf.numPages);
        const startP = Math.max(1, Math.min(initialPage ?? doc.last_page ?? 1, pdf.numPages));
        setPageNum(startP);

        // Extract bookmarks/outline -> physical 1-based pages
        const rawOutline = await pdf.getOutline();
        const resolvedOutline: OutlineCandidate[] = [];
        if (rawOutline && rawOutline.length > 0) {
          for (const item of rawOutline) {
            try {
              let dest = item.dest;
              if (typeof dest === 'string') {
                dest = await pdf.getDestination(dest);
              }
              if (Array.isArray(dest) && dest[0]) {
                const idx = await pdf.getPageIndex(dest[0] as Parameters<typeof pdf.getPageIndex>[0]);
                resolvedOutline.push({
                  title: item.title || `第 ${idx + 1} 页`,
                  pageStart: idx + 1,
                  pageEnd: idx + 1,
                  selected: true,
                });
              }
            } catch {
              // ignore broken bookmark destinations per Section 5.1
            }
          }
          resolvedOutline.sort((a, b) => a.pageStart - b.pageStart);
          for (let i = 0; i < resolvedOutline.length; i++) {
            const next = resolvedOutline[i + 1];
            resolvedOutline[i]!.pageEnd = next
              ? Math.max(resolvedOutline[i]!.pageStart, next.pageStart - 1)
              : pdf.numPages;
          }
        }
        setOutlineCandidates(resolvedOutline);

        // Sync discovered totalPages / outline back to document metadata if changed
        if (pdf.numPages !== doc.total_pages || (resolvedOutline.length > 0 && !doc.outline_json)) {
          void memoApi
            .updateDocumentMeta(newOpId('docmeta'), doc.id, {
              totalPages: pdf.numPages,
              outline: resolvedOutline.length > 0 ? resolvedOutline : undefined,
            })
            .catch(() => {});
        }
        setLoading(false);
      } catch (err) {
        if (!cancelled) {
          setLoadError(err instanceof Error ? err.message : String(err));
          setLoading(false);
        }
      }
    })();

    return () => {
      cancelled = true;
      if (pdfDocRef.current) {
        void pdfDocRef.current.loadingTask.destroy();
        pdfDocRef.current = null;
      }
    };
  }, [doc.id, isPdf]);

  // Render active PDF page onto Canvas + text layer
  useEffect(() => {
    if (!isPdf || loading || !pdfDocRef.current || !canvasRef.current) return;
    let renderTask: pdfjsLib.RenderTask | null = null;
    let cancelled = false;

    void (async () => {
      try {
        const pdf = pdfDocRef.current!;
        const page = await pdf.getPage(pageNum);
        if (cancelled) return;

        const dpr = Math.min(window.devicePixelRatio || 1, 2);
        const viewport = page.getViewport({ scale, rotation: (page.rotate + rotation) % 360 });
        viewportRef.current = viewport;
        setViewportDims({ w: viewport.width, h: viewport.height });

        const canvas = canvasRef.current!;
        canvas.width = Math.floor(viewport.width * dpr);
        canvas.height = Math.floor(viewport.height * dpr);
        canvas.style.width = `${viewport.width}px`;
        canvas.style.height = `${viewport.height}px`;

        const ctx = canvas.getContext('2d');
        if (!ctx) return;
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

        renderTask = page.render({ canvasContext: ctx, viewport, canvas });
        await renderTask.promise;
        if (cancelled) return;

        // Extract text layer for selection; if 0 items (scanned page), auto-enable Box Mode!
        const textContent = await page.getTextContent();
        if (cancelled) return;
        const spans: PdfTextSpan[] = [];
        for (const item of textContent.items) {
          if (!('str' in item) || !item.str) continue;
          const tx = pdfjsLib.Util.transform(viewport.transform, item.transform);
          const fontHeight = Math.hypot(tx[2] ?? 0, tx[3] ?? 0) || 12;
          spans.push({
            str: item.str,
            left: tx[4] ?? 0,
            top: (tx[5] ?? 0) - fontHeight,
            fontSize: fontHeight,
            width: item.width * scale,
          });
        }
        setTextSpans(spans);
        if (spans.length === 0) {
          setHasTextLayer(false);
          setBoxMode(true);
        } else {
          setHasTextLayer(true);
        }

        // Persist last_page locally
        void memoApi.setReaderLastPage(doc.id, pageNum).catch(() => {});
      } catch (err) {
        if (!cancelled && !(err instanceof Error && err.name === 'RenderingCancelledException')) {
          setLoadError(err instanceof Error ? err.message : String(err));
        }
      }
    })();

    return () => {
      cancelled = true;
      renderTask?.cancel();
    };
  }, [isPdf, loading, pageNum, scale, rotation, doc.id]);

  // Project saved pdf-user anchors onto current viewport for crisp highlight overlays
  const projectedAnchorBoxes = useMemo(() => {
    const vp = viewportRef.current;
    if (!isPdf || !vp) return [];
    const boxes: Array<{
      anchorId: string;
      left: number;
      top: number;
      width: number;
      height: number;
      highlighted: boolean;
    }> = [];
    for (const a of anchors) {
      if (!a.rect_json) continue;
      try {
        const parsed = JSON.parse(a.rect_json) as PdfUserRectPayload;
        if (parsed.space !== 'pdf-user' || !Array.isArray(parsed.rects)) continue;
        for (const rect of parsed.rects) {
          const [vx1, vy1] = vp.convertToViewportPoint(rect[0], rect[1]);
          const [vx2, vy2] = vp.convertToViewportPoint(rect[2], rect[3]);
          const left = Math.min(vx1, vx2);
          const top = Math.min(vy1, vy2);
          const width = Math.abs(vx2 - vx1);
          const height = Math.abs(vy2 - vy1);
          if (width > 2 && height > 2) {
            boxes.push({
              anchorId: a.id,
              left,
              top,
              width,
              height,
              highlighted: a.id === highlightAnchorId,
            });
          }
        }
      } catch {
        // ignore invalid rect
      }
    }
    return boxes;
  }, [anchors, isPdf, viewportDims, highlightAnchorId]);

  // Capture text selection in PDF text layer or plain source
  const captureTextSelection = useCallback(() => {
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed) return;
    const text = sel.toString().trim();
    if (!text) return;

    if (isPdf) {
      const fullPageText = textSpans.map((s) => s.str).join(' ');
      const idx = fullPageText.indexOf(text);
      const surrounding =
        idx >= 0
          ? fullPageText.slice(Math.max(0, idx - 180), Math.min(fullPageText.length, idx + text.length + 180))
          : fullPageText.slice(0, 400);
      setSelection({
        mode: 'text',
        pageNumber: pageNum,
        selectedText: text,
        surroundingText: surrounding,
        rect: null,
        cropPngBase64: null,
      });
    } else {
      const start = plainText.indexOf(text);
      const end = start >= 0 ? start + text.length : 0;
      const surrounding =
        start >= 0 ? plainText.slice(Math.max(0, start - 200), Math.min(plainText.length, end + 200)) : '';
      setSelection({
        mode: 'text',
        pageNumber: null,
        selectedText: text,
        surroundingText: surrounding,
        rect: start >= 0 ? { v: 1, space: 'text-offset', start, end } : null,
        cropPngBase64: null,
      });
    }
  }, [isPdf, pageNum, textSpans, plainText]);

  // Complete Box-Selection -> convert CSS rect to pdf-user coords + 2x DPR PNG crop
  const finishBoxSelection = useCallback(() => {
    if (!dragStart || !dragCurrent || !viewportRef.current || !canvasRef.current) {
      setDragStart(null);
      setDragCurrent(null);
      return;
    }
    const x1 = Math.max(0, Math.min(dragStart.x, dragCurrent.x));
    const y1 = Math.max(0, Math.min(dragStart.y, dragCurrent.y));
    const x2 = Math.min(viewportDims.w, Math.max(dragStart.x, dragCurrent.x));
    const y2 = Math.min(viewportDims.h, Math.max(dragStart.y, dragCurrent.y));
    setDragStart(null);
    setDragCurrent(null);

    if (x2 - x1 < 8 || y2 - y1 < 8) return;

    const vp = viewportRef.current;
    // Exact inverse viewport transform -> PDF user space (independent of zoom, DPR, and rotation!)
    const [ux1, uy1] = vp.convertToPdfPoint(x1, y1);
    const [ux2, uy2] = vp.convertToPdfPoint(x2, y2);
    const pdfUserRect: PdfUserRectPayload = {
      v: 1,
      space: 'pdf-user',
      rects: [[Math.min(ux1, ux2), Math.min(uy1, uy2), Math.max(ux1, ux2), Math.max(uy1, uy2)]],
    };

    // High-DPI crop from rendered canvas (capped at 2000px to keep PNG crisp & compact)
    const srcCanvas = canvasRef.current;
    const scaleX = srcCanvas.width / Math.max(1, viewportDims.w);
    const scaleY = srcCanvas.height / Math.max(1, viewportDims.h);
    const sx = Math.floor(x1 * scaleX);
    const sy = Math.floor(y1 * scaleY);
    const sw = Math.max(1, Math.floor((x2 - x1) * scaleX));
    const sh = Math.max(1, Math.floor((y2 - y1) * scaleY));

    const maxDim = 2000;
    const ratio = Math.min(1, maxDim / Math.max(sw, sh));
    const outW = Math.max(1, Math.round(sw * ratio));
    const outH = Math.max(1, Math.round(sh * ratio));

    const offscreen = window.document.createElement('canvas');
    offscreen.width = outW;
    offscreen.height = outH;
    const octx = offscreen.getContext('2d');
    let cropBase64: string | null = null;
    if (octx) {
      octx.drawImage(srcCanvas, sx, sy, sw, sh, 0, 0, outW, outH);
      const dataUrl = offscreen.toDataURL('image/png');
      cropBase64 = dataUrl.replace(/^data:image\/png;base64,/, '');
    }

    const pageText = textSpans.map((s) => s.str).join(' ').slice(0, 600);
    setSelection({
      mode: 'box',
      pageNumber: pageNum,
      selectedText: '',
      surroundingText: pageText,
      rect: pdfUserRect,
      cropPngBase64: cropBase64,
    });
  }, [dragStart, dragCurrent, viewportDims, pageNum, textSpans]);

  const openActionModal = useCallback(
    (kind: 'extract' | 'card' | 'companion') => {
      if (!selection) {
        onToast('请先划选文本，或按 Alt+B 框选公式区域');
        return;
      }
      const snippet = selection.selectedText || `${doc.title} P.${selection.pageNumber ?? 1} 框选区域`;
      setModalTitle(snippet.slice(0, 48));
      setModalContent(selection.selectedText || `（来自 ${doc.title} 第 ${selection.pageNumber ?? 1} 页公式框选）`);
      setModalAnswer('');
      setModalQuestion('');
      setActionModal(kind);
    },
    [selection, doc.title, onToast],
  );

  // Keyboard shortcuts (Section 8.2: ignored inside inputs & IME composition)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || isEditableTarget(e.target)) return;
      if (e.altKey && (e.key === 'b' || e.key === 'B') && isPdf) {
        e.preventDefault();
        if (!hasTextLayer) {
          onToast('当前为扫描页（无文本层），保持公式框选模式');
          return;
        }
        setBoxMode((b) => !b);
      } else if (e.altKey && (e.key === 'x' || e.key === 'X')) {
        e.preventDefault();
        openActionModal('extract');
      } else if (e.altKey && (e.key === 'z' || e.key === 'Z')) {
        e.preventDefault();
        openActionModal('card');
      } else if (e.altKey && (e.key === 'q' || e.key === 'Q')) {
        e.preventDefault();
        openActionModal('companion');
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [isPdf, hasTextLayer, openActionModal, onToast]);

  async function handleConfirmAction() {
    if (!selection || !actionModal) return;
    setSubmitting(true);
    try {
      // 1. Always save reading anchor first (with crop PNG if boxed)
      const setActive = actionModal === 'companion';
      const ancRes = await memoApi.createAnchor(newOpId('anc'), {
        documentId: doc.id,
        pageNumber: selection.pageNumber,
        rect: selection.rect,
        selectedText: selection.selectedText,
        surroundingText: selection.surroundingText,
        cropPngBase64: selection.cropPngBase64,
        userQuestion: modalQuestion,
        setActive,
      });
      const anchorId = ancRes.result.id;

      if (actionModal === 'extract') {
        if (!modalTrackId) throw new Error('请先选择归属学科');
        await memoApi.createNode(newOpId('ext'), {
          type: 'topic',
          trackId: modalTrackId,
          chapterId: modalChapterId || null,
          documentId: doc.id,
          originAnchorId: anchorId,
          title: modalTitle.trim() || '文档摘录',
          contentMd: modalContent,
          isExtract: true,
        });
        onToast('已摘录为溯源 Topic（+1 分）并绑定原文坐标');
      } else if (actionModal === 'card') {
        if (!modalTrackId) throw new Error('请先选择归属学科');
        await memoApi.createNode(newOpId('crd'), {
          type: 'item',
          trackId: modalTrackId,
          chapterId: modalChapterId || null,
          documentId: doc.id,
          originAnchorId: anchorId,
          title: modalTitle.trim() || '新闪卡',
          contentMd: modalContent,
          answerMd: modalAnswer,
          cardSubtype: modalContent.includes('{{c1::') ? 'cloze' : 'qa',
        });
        onToast('已创建原子闪卡并加入 FSRS 队列');
      } else {
        onToast('已设为本机伴读锚点（可在 Antigravity 中直接提问，零截图！）');
      }

      setActionModal(null);
      setSelection(null);
      await loadAnchors();
      onDataChanged();
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  }

  async function handleImportToc() {
    if (!modalTrackId) {
      onToast('请先创建或选择目标学科');
      return;
    }
    const entries = outlineCandidates
      .filter((c) => c.selected && c.title.trim())
      .map((c) => ({ title: c.title.trim(), pageStart: c.pageStart, pageEnd: c.pageEnd }));
    if (entries.length === 0) return;
    setSubmitting(true);
    try {
      await memoApi.importTocChapters(newOpId('toc'), doc.id, modalTrackId, entries);
      onToast(`已导入 ${entries.length} 个 PDF 章节并绑定物理页码`);
      setShowTocModal(false);
      onDataChanged();
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  }

  const trackChapters = useMemo(
    () => chapters.filter((c) => c.track_id === modalTrackId),
    [chapters, modalTrackId],
  );

  return (
    <div className="flex flex-col h-[calc(100vh-5rem)] rounded-xl border border-slate-800 bg-slate-900/70 overflow-hidden">
      {/* Reader Toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-2.5 border-b border-slate-800 bg-slate-950/70 text-xs">
        <div className="flex items-center gap-2 min-w-0">
          <FileCode2 className="w-4 h-4 text-emerald-400 shrink-0" />
          <span className="font-semibold text-slate-100 truncate max-w-xs">{doc.title}</span>
          <span className="px-1.5 py-0.5 rounded bg-slate-800 font-mono text-[10px] uppercase text-slate-400">
            {doc.file_ext}
          </span>
        </div>

        {isPdf ? (
          <div className="flex items-center gap-1.5 flex-wrap">
            <button
              type="button"
              disabled={pageNum <= 1}
              onClick={() => setPageNum((p) => Math.max(1, p - 1))}
              className="p-1.5 rounded bg-slate-800 hover:bg-slate-700 disabled:opacity-40 cursor-pointer"
              title="上一页"
            >
              <ChevronLeft className="w-3.5 h-3.5" />
            </button>
            <span className="font-mono px-2 text-slate-200">
              {pageNum} / {numPages}
            </span>
            <button
              type="button"
              disabled={pageNum >= numPages}
              onClick={() => setPageNum((p) => Math.min(numPages, p + 1))}
              className="p-1.5 rounded bg-slate-800 hover:bg-slate-700 disabled:opacity-40 cursor-pointer"
              title="下一页"
            >
              <ChevronRight className="w-3.5 h-3.5" />
            </button>

            <span className="w-px h-4 bg-slate-800 mx-1" />

            <button
              type="button"
              onClick={() => setScale((s) => Math.max(0.75, +(s - 0.25).toFixed(2)))}
              className="p-1.5 rounded bg-slate-800 hover:bg-slate-700 cursor-pointer"
              title="缩小"
            >
              <ZoomOut className="w-3.5 h-3.5" />
            </button>
            <span className="font-mono text-slate-300 w-11 text-center">{Math.round(scale * 100)}%</span>
            <button
              type="button"
              onClick={() => setScale((s) => Math.min(2.5, +(s + 0.25).toFixed(2)))}
              className="p-1.5 rounded bg-slate-800 hover:bg-slate-700 cursor-pointer"
              title="放大"
            >
              <ZoomIn className="w-3.5 h-3.5" />
            </button>
            <button
              type="button"
              onClick={() => setRotation((r) => (r + 90) % 360)}
              className="p-1.5 rounded bg-slate-800 hover:bg-slate-700 cursor-pointer"
              title="顺时针旋转 90°"
            >
              <RotateCw className="w-3.5 h-3.5" />
            </button>

            <span className="w-px h-4 bg-slate-800 mx-1" />

            <button
              type="button"
              onClick={() => {
                if (!hasTextLayer) {
                  onToast('扫描页无文本层，自动保持框选模式');
                  return;
                }
                setBoxMode((b) => !b);
              }}
              className={`inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded font-medium cursor-pointer ${
                boxMode ? 'bg-emerald-600 text-white' : 'bg-slate-800 text-slate-300 hover:bg-slate-700'
              }`}
              title="Alt+B 切换文字划选与公式框选裁图"
            >
              {boxMode ? <Crop className="w-3.5 h-3.5" /> : <Highlighter className="w-3.5 h-3.5" />}
              {boxMode ? '公式框选 (Alt+B)' : '文字划选 (Alt+B)'}
            </button>

            {outlineCandidates.length > 0 && (
              <button
                type="button"
                onClick={() => setShowTocModal(true)}
                className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded bg-slate-800 hover:bg-slate-700 text-emerald-300 cursor-pointer"
              >
                <BookMarked className="w-3.5 h-3.5" />
                书签生章 ({outlineCandidates.length})
              </button>
            )}
          </div>
        ) : doc.file_ext === 'md' ? (
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={() => setMdRenderMode(mdRenderMode === 'rendered' ? 'source' : 'rendered')}
              className="px-2.5 py-1 rounded bg-slate-800 hover:bg-slate-700 text-slate-200 cursor-pointer"
            >
              {mdRenderMode === 'rendered' ? '切至源码划选' : '切至 KaTeX 渲染'}
            </button>
          </div>
        ) : null}

        {/* Action buttons equivalent to Alt+X / Alt+Z / Alt+Q */}
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            disabled={!selection}
            onClick={() => openActionModal('extract')}
            className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded bg-slate-800 hover:bg-slate-700 disabled:opacity-40 text-slate-100 cursor-pointer"
          >
            <Scissors className="w-3.5 h-3.5 text-emerald-400" />
            摘录 Alt+X
          </button>
          <button
            type="button"
            disabled={!selection}
            onClick={() => openActionModal('card')}
            className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded bg-slate-800 hover:bg-slate-700 disabled:opacity-40 text-slate-100 cursor-pointer"
          >
            <Layers className="w-3.5 h-3.5 text-sky-400" />
            制卡 Alt+Z
          </button>
          <button
            type="button"
            disabled={!selection}
            onClick={() => openActionModal('companion')}
            className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded bg-emerald-700 hover:bg-emerald-600 disabled:opacity-40 text-white font-medium cursor-pointer"
          >
            <MessageSquarePlus className="w-3.5 h-3.5" />
            设伴读锚点 Alt+Q
          </button>
        </div>
      </div>

      {/* Main Split Body */}
      <div className="flex-1 flex min-h-0 overflow-hidden">
        {/* Center Viewport */}
        <div className="flex-1 overflow-auto bg-slate-950/90 p-6 flex flex-col items-center">
          {loading ? (
            <div className="text-sm text-slate-400 mt-20">正在离线加载文档...</div>
          ) : loadError ? (
            <div className="text-sm text-rose-400 mt-10 max-w-md text-center">{loadError}</div>
          ) : isPdf ? (
            <div className="space-y-3 flex flex-col items-center">
              {!hasTextLayer && (
                <div className="text-xs px-3 py-1.5 rounded-lg bg-amber-950/60 border border-amber-700/50 text-amber-200">
                  当前页无文本层（扫描页），已自动启用公式/区域框选模式：直接按住左键拖拽框选
                </div>
              )}
              <div
                ref={pageBoxRef}
                onMouseUp={() => {
                  if (boxMode) finishBoxSelection();
                  else captureTextSelection();
                }}
                onMouseDown={(e) => {
                  if (!boxMode || !pageBoxRef.current) return;
                  const rect = pageBoxRef.current.getBoundingClientRect();
                  const x = e.clientX - rect.left;
                  const y = e.clientY - rect.top;
                  setDragStart({ x, y });
                  setDragCurrent({ x, y });
                }}
                onMouseMove={(e) => {
                  if (!boxMode || !dragStart || !pageBoxRef.current) return;
                  const rect = pageBoxRef.current.getBoundingClientRect();
                  setDragCurrent({
                    x: Math.max(0, Math.min(viewportDims.w, e.clientX - rect.left)),
                    y: Math.max(0, Math.min(viewportDims.h, e.clientY - rect.top)),
                  });
                }}
                className={`relative shadow-2xl border border-slate-800 bg-white ${
                  boxMode ? 'cursor-crosshair select-none' : 'select-text'
                }`}
                style={{ width: viewportDims.w || 'auto', height: viewportDims.h || 'auto' }}
              >
                <canvas ref={canvasRef} className="block" />

                {/* Transparent selectable PDF text layer */}
                {!boxMode && hasTextLayer && (
                  <div className="absolute inset-0 overflow-hidden">
                    {textSpans.map((sp, idx) => (
                      <span
                        key={idx}
                        style={{
                          position: 'absolute',
                          left: `${sp.left}px`,
                          top: `${sp.top}px`,
                          fontSize: `${sp.fontSize}px`,
                          lineHeight: 1,
                          color: 'transparent',
                          whiteSpace: 'pre',
                        }}
                      >
                        {sp.str}
                      </span>
                    ))}
                  </div>
                )}

                {/* Re-projected pdf-user anchor overlays */}
                {projectedAnchorBoxes.map((b, idx) => (
                  <div
                    key={`${b.anchorId}-${idx}`}
                    style={{
                      position: 'absolute',
                      left: `${b.left}px`,
                      top: `${b.top}px`,
                      width: `${b.width}px`,
                      height: `${b.height}px`,
                    }}
                    className={`pointer-events-none border-2 rounded-xs ${
                      b.highlighted
                        ? 'border-amber-400 bg-amber-400/25'
                        : 'border-emerald-500/80 bg-emerald-500/15'
                    }`}
                  />
                ))}

                {/* Active drag box preview */}
                {dragStart && dragCurrent && (
                  <div
                    style={{
                      position: 'absolute',
                      left: `${Math.min(dragStart.x, dragCurrent.x)}px`,
                      top: `${Math.min(dragStart.y, dragCurrent.y)}px`,
                      width: `${Math.abs(dragCurrent.x - dragStart.x)}px`,
                      height: `${Math.abs(dragCurrent.y - dragStart.y)}px`,
                    }}
                    className="pointer-events-none border-2 border-dashed border-emerald-400 bg-emerald-400/20"
                  />
                )}
              </div>
            </div>
          ) : (
            <div
              className="w-full max-w-4xl rounded-xl border border-slate-800 bg-slate-900/90 p-6"
              onMouseUp={captureTextSelection}
            >
              {doc.file_ext === 'md' && mdRenderMode === 'rendered' ? (
                <MarkdownMath content={plainText} />
              ) : (
                <pre
                  ref={sourcePreRef}
                  className="text-xs font-mono text-slate-200 leading-relaxed whitespace-pre-wrap select-text"
                >
                  {plainText.split('\n').map((line, i) => (
                    <div key={i} className="flex gap-4 hover:bg-slate-800/40 px-1 rounded-xs">
                      <span className="select-none text-slate-600 w-8 text-right shrink-0">{i + 1}</span>
                      <span className="flex-1">{line || ' '}</span>
                    </div>
                  ))}
                </pre>
              )}
            </div>
          )}
        </div>

        {/* Right Sidebar: Current Selection & Saved Anchors */}
        <aside className="w-72 border-l border-slate-800 bg-slate-900/80 p-4 overflow-y-auto space-y-4 shrink-0">
          {selection && (
            <div className="rounded-lg border border-emerald-500/50 bg-emerald-950/30 p-3 space-y-2">
              <div className="flex items-center justify-between text-xs font-medium text-emerald-300">
                <span>已捕获选区（{selection.mode === 'box' ? 'PDF 坐标框选' : '划选文本'}）</span>
                <button
                  type="button"
                  onClick={() => setSelection(null)}
                  className="text-slate-400 hover:text-slate-200 cursor-pointer"
                >
                  清除
                </button>
              </div>
              {selection.cropPngBase64 && (
                <img
                  src={`data:image/png;base64,${selection.cropPngBase64}`}
                  alt="框选裁图预览"
                  className="w-full rounded border border-slate-700 bg-white max-h-40 object-contain"
                />
              )}
              {selection.selectedText && (
                <p className="text-xs text-slate-200 line-clamp-4 bg-slate-950/70 p-2 rounded">
                  {selection.selectedText}
                </p>
              )}
              <div className="grid grid-cols-3 gap-1.5 pt-1">
                <button
                  type="button"
                  onClick={() => openActionModal('extract')}
                  className="px-2 py-1 rounded bg-slate-800 hover:bg-slate-700 text-[11px] text-slate-100 cursor-pointer"
                >
                  摘录
                </button>
                <button
                  type="button"
                  onClick={() => openActionModal('card')}
                  className="px-2 py-1 rounded bg-slate-800 hover:bg-slate-700 text-[11px] text-slate-100 cursor-pointer"
                >
                  制卡
                </button>
                <button
                  type="button"
                  onClick={() => openActionModal('companion')}
                  className="px-2 py-1 rounded bg-emerald-600 hover:bg-emerald-500 text-[11px] text-white font-medium cursor-pointer"
                >
                  伴读
                </button>
              </div>
            </div>
          )}

          <div className="space-y-2">
            <h3 className="text-xs font-semibold text-slate-300 uppercase tracking-wider">
              {isPdf ? `第 ${pageNum} 页锚点记录` : '文档锚点记录'} ({anchors.length})
            </h3>
            {anchors.length === 0 ? (
              <p className="text-xs text-slate-500">
                划选文本或按 Alt+B 框选公式后，可保存为溯源摘录、闪卡或本机伴读锚点。
              </p>
            ) : (
              anchors.map((a) => (
                <div
                  key={a.id}
                  className="rounded-lg border border-slate-800 bg-slate-950/70 p-2.5 space-y-1.5 text-xs"
                >
                  <div className="flex items-center justify-between text-[11px] text-slate-400">
                    <span className="font-mono">
                      {a.page_number ? `P.${a.page_number}` : '文本偏移'}
                    </span>
                    <button
                      type="button"
                      onClick={() => {
                        const textToCopy = `[MemoFlow ${doc.title}${a.page_number ? ` P.${a.page_number}` : ''}]\n${a.selected_text || '(公式裁图)'}\n${a.user_question ? `问题：${a.user_question}` : ''}`;
                        void navigator.clipboard.writeText(textToCopy);
                        onToast('已复制锚点上下文，可直接粘贴提问');
                      }}
                      className="inline-flex items-center gap-1 text-emerald-400 hover:text-emerald-300 cursor-pointer"
                    >
                      <Copy className="w-3 h-3" /> 复制
                    </button>
                  </div>
                  {a.crop_blob_sha256 && cropPreviews[a.crop_blob_sha256] && (
                    <img
                      src={cropPreviews[a.crop_blob_sha256]}
                      alt="保存的公式裁图"
                      className="w-full rounded border border-slate-800 bg-white max-h-32 object-contain"
                    />
                  )}
                  {a.selected_text && <p className="text-slate-300 line-clamp-3">{a.selected_text}</p>}
                  {a.user_question && (
                    <p className="text-emerald-300/90 text-[11px]">问：{a.user_question}</p>
                  )}
                </div>
              ))
            )}
          </div>
        </aside>
      </div>

      {/* Action Modal: Extract Topic / Create Item / Companion Anchor */}
      {actionModal && selection && (
        <div
          className="fixed inset-0 z-50 bg-black/75 flex items-center justify-center p-4"
          onClick={() => setActionModal(null)}
        >
          <div
            className="w-full max-w-lg rounded-xl border border-slate-700 bg-slate-900 p-5 space-y-4 shadow-2xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between">
              <h3 className="text-base font-semibold text-slate-100 flex items-center gap-2">
                <Sparkles className="w-4 h-4 text-emerald-400" />
                {actionModal === 'extract'
                  ? '摘录为溯源 Topic'
                  : actionModal === 'card'
                    ? '手工制作原子闪卡'
                    : '确认设为本机伴读锚点（免截图提问）'}
              </h3>
            </div>

            {selection.cropPngBase64 && (
              <div className="rounded-lg border border-slate-800 bg-white p-2 flex justify-center">
                <img
                  src={`data:image/png;base64,${selection.cropPngBase64}`}
                  alt="即将保存的公式裁图"
                  className="max-h-40 object-contain"
                />
              </div>
            )}

            {actionModal === 'companion' ? (
              <div className="space-y-3 text-xs">
                <div className="p-3 rounded-lg bg-slate-950 border border-slate-800 text-slate-300 space-y-1">
                  <div>
                    <strong>即将共享的来源：</strong>
                    {doc.title} {selection.pageNumber ? `第 ${selection.pageNumber} 页` : ''}
                  </div>
                  <div>
                    <strong>包含内容：</strong>
                    {selection.selectedText ? `划选文本 (${selection.selectedText.length} 字)` : '仅当前框选公式裁图（不发送整本 PDF）'}
                  </div>
                </div>
                <label className="block space-y-1">
                  <span className="text-slate-300">你的卡壳点 / 问题（可选）</span>
                  <textarea
                    rows={3}
                    value={modalQuestion}
                    onChange={(e) => setModalQuestion(e.target.value)}
                    placeholder="例如：这一步矩阵对角化为什么要求特征向量线性无关？"
                    className="w-full rounded-lg bg-slate-950 border border-slate-700 px-3 py-2 text-sm text-slate-100 focus:outline-none focus:border-emerald-500"
                  />
                </label>
              </div>
            ) : (
              <div className="space-y-3 text-xs">
                <div className="grid grid-cols-2 gap-2">
                  <label className="block space-y-1">
                    <span className="text-slate-400">归属学科</span>
                    <select
                      value={modalTrackId}
                      onChange={(e) => setModalTrackId(e.target.value)}
                      className="w-full rounded-lg bg-slate-950 border border-slate-700 px-2.5 py-2 text-slate-100"
                    >
                      {tracks.map((t) => (
                        <option key={t.id} value={t.id}>
                          {t.name}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label className="block space-y-1">
                    <span className="text-slate-400">归属章节（可选）</span>
                    <select
                      value={modalChapterId}
                      onChange={(e) => setModalChapterId(e.target.value)}
                      className="w-full rounded-lg bg-slate-950 border border-slate-700 px-2.5 py-2 text-slate-100"
                    >
                      <option value="">未指定章节</option>
                      {trackChapters.map((c) => (
                        <option key={c.id} value={c.id}>
                          {c.title}
                        </option>
                      ))}
                    </select>
                  </label>
                </div>
                <label className="block space-y-1">
                  <span className="text-slate-400">标题</span>
                  <input
                    value={modalTitle}
                    onChange={(e) => setModalTitle(e.target.value)}
                    className="w-full rounded-lg bg-slate-950 border border-slate-700 px-3 py-2 text-sm text-slate-100"
                  />
                </label>
                <label className="block space-y-1">
                  <span className="text-slate-400">
                    {actionModal === 'card' ? '闪卡正面（支持 $LaTeX$ 与 {{c1::挖空}}）' : '摘录正文（支持 Markdown + $LaTeX$）'}
                  </span>
                  <textarea
                    rows={4}
                    value={modalContent}
                    onChange={(e) => setModalContent(e.target.value)}
                    className="w-full rounded-lg bg-slate-950 border border-slate-700 px-3 py-2 text-sm font-mono text-slate-100"
                  />
                </label>
                {actionModal === 'card' && (
                  <label className="block space-y-1">
                    <span className="text-slate-400">闪卡背面 / 标准答案</span>
                    <textarea
                      rows={3}
                      value={modalAnswer}
                      onChange={(e) => setModalAnswer(e.target.value)}
                      className="w-full rounded-lg bg-slate-950 border border-slate-700 px-3 py-2 text-sm font-mono text-slate-100"
                    />
                  </label>
                )}
              </div>
            )}

            <div className="flex justify-end gap-2 pt-2">
              <button
                type="button"
                onClick={() => setActionModal(null)}
                className="px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-xs text-slate-300 cursor-pointer"
              >
                取消
              </button>
              <button
                type="button"
                disabled={submitting}
                onClick={() => void handleConfirmAction()}
                className="px-4 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 text-xs font-medium text-white cursor-pointer"
              >
                {submitting ? '提交中...' : actionModal === 'companion' ? '授权并设为本机伴读锚点' : '确认保存'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* PDF Bookmark/TOC Preview & Import Modal */}
      {showTocModal && (
        <div
          className="fixed inset-0 z-50 bg-black/75 flex items-center justify-center p-4"
          onClick={() => setShowTocModal(false)}
        >
          <div
            className="w-full max-w-xl rounded-xl border border-slate-700 bg-slate-900 p-5 space-y-4 shadow-2xl"
            onClick={(e) => e.stopPropagation()}
          >
            <h3 className="text-base font-semibold text-slate-100">预览 PDF 书签目录并一键建章</h3>
            <label className="block text-xs space-y-1">
              <span className="text-slate-400">导入到学科</span>
              <select
                value={modalTrackId}
                onChange={(e) => setModalTrackId(e.target.value)}
                className="w-full rounded-lg bg-slate-950 border border-slate-700 px-2.5 py-2 text-slate-100"
              >
                {tracks.map((t) => (
                  <option key={t.id} value={t.id}>
                    {t.name}
                  </option>
                ))}
              </select>
            </label>
            <div className="max-h-72 overflow-y-auto space-y-2 pr-1">
              {outlineCandidates.map((c, idx) => (
                <div key={idx} className="flex items-center gap-2 text-xs bg-slate-950 p-2 rounded border border-slate-800">
                  <input
                    type="checkbox"
                    checked={c.selected}
                    onChange={(e) =>
                      setOutlineCandidates((prev) =>
                        prev.map((item, i) => (i === idx ? { ...item, selected: e.target.checked } : item)),
                      )
                    }
                  />
                  <input
                    value={c.title}
                    onChange={(e) =>
                      setOutlineCandidates((prev) =>
                        prev.map((item, i) => (i === idx ? { ...item, title: e.target.value } : item)),
                      )
                    }
                    className="flex-1 bg-transparent text-slate-100 focus:outline-none border-b border-transparent focus:border-emerald-500"
                  />
                  <span className="text-slate-500 font-mono">P.</span>
                  <input
                    type="number"
                    min={1}
                    max={numPages}
                    value={c.pageStart}
                    onChange={(e) =>
                      setOutlineCandidates((prev) =>
                        prev.map((item, i) => (i === idx ? { ...item, pageStart: Number(e.target.value) || 1 } : item)),
                      )
                    }
                    className="w-12 bg-slate-900 border border-slate-700 rounded px-1 py-0.5 text-center font-mono text-slate-200"
                  />
                  <span className="text-slate-500">–</span>
                  <input
                    type="number"
                    min={1}
                    max={numPages}
                    value={c.pageEnd}
                    onChange={(e) =>
                      setOutlineCandidates((prev) =>
                        prev.map((item, i) => (i === idx ? { ...item, pageEnd: Number(e.target.value) || 1 } : item)),
                      )
                    }
                    className="w-12 bg-slate-900 border border-slate-700 rounded px-1 py-0.5 text-center font-mono text-slate-200"
                  />
                </div>
              ))}
            </div>
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setShowTocModal(false)}
                className="px-3 py-1.5 rounded-lg bg-slate-800 text-xs text-slate-300 cursor-pointer"
              >
                取消
              </button>
              <button
                type="button"
                disabled={submitting}
                onClick={() => void handleImportToc()}
                className="px-4 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-xs font-medium text-white cursor-pointer"
              >
                {submitting ? '导入中...' : '确认建章'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
