import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import * as pdfjsLib from 'pdfjs-dist';
import pdfWorkerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import {
  BookMarked,
  ChevronLeft,
  ChevronRight,
  Copy,
  PanelRightClose,
  PanelRightOpen,
  RotateCw,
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
  const [missingBlobLocal, setMissingBlobLocal] = useState(false);
  const [downloadingBlob, setDownloadingBlob] = useState(false);
  const [reloadSeq, setReloadSeq] = useState(0);
  const [showInspector, setShowInspector] = useState(true);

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

  const [plainText, setPlainText] = useState<string>('');
  const [mdRenderMode, setMdRenderMode] = useState<'rendered' | 'source'>('rendered');

  const [dragStart, setDragStart] = useState<{ x: number; y: number } | null>(null);
  const [dragCurrent, setDragCurrent] = useState<{ x: number; y: number } | null>(null);

  const [anchors, setAnchors] = useState<ReadingAnchorItem[]>([]);
  const [cropPreviews, setCropPreviews] = useState<Record<string, string>>({});
  const [selection, setSelection] = useState<ActiveSelectionDraft | null>(null);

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

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setLoadError(null);
    setMissingBlobLocal(false);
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
              // ignore broken destination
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
          const msg = err instanceof Error ? err.message : String(err);
          if (msg.includes('BLOB_MISSING_LOCAL') || msg.includes('404')) {
            setMissingBlobLocal(true);
          } else {
            setLoadError(msg);
          }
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
  }, [doc.id, isPdf, reloadSeq]);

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
    const [ux1, uy1] = vp.convertToPdfPoint(x1, y1);
    const [ux2, uy2] = vp.convertToPdfPoint(x2, y2);
    const pdfUserRect: PdfUserRectPayload = {
      v: 1,
      space: 'pdf-user',
      rects: [[Math.min(ux1, ux2), Math.min(uy1, uy2), Math.max(ux1, ux2), Math.max(uy1, uy2)]],
    };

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
      const snippet = selection.selectedText || `${doc.title} 第 ${selection.pageNumber ?? 1} 页框选`;
      setModalTitle(snippet.slice(0, 48));
      setModalContent(selection.selectedText || `来自 ${doc.title} 第 ${selection.pageNumber ?? 1} 页公式框选`);
      setModalAnswer('');
      setModalQuestion('');
      setActionModal(kind);
    },
    [selection, doc.title, onToast],
  );

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || isEditableTarget(e.target)) return;
      if (e.altKey && (e.key === 'b' || e.key === 'B') && isPdf) {
        e.preventDefault();
        if (!hasTextLayer) {
          onToast('当前为扫描页，保持公式框选模式');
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
        onToast('已摘录为溯源概念切片 (+1 分)');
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
        onToast('已创建原子闪卡并加入队列');
      } else {
        onToast('已设为本机伴读锚点，可在 Antigravity 中直接提问');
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
      onToast(`已导入 ${entries.length} 个章节并绑定物理页码`);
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
    <div className="flex flex-col h-[calc(100vh-3.5rem)] bg-[var(--bg-reader-stage)]">
      {/* Crisp Single-Row Studio Toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-2 border-b border-[var(--line-hairline)] bg-[var(--bg-surface)] type-sm">
        <div className="flex items-center gap-3 min-w-0">
          <span className="font-semibold text-[var(--ink-primary)] truncate max-w-xs">{doc.title}</span>
          <span className="text-[var(--ink-tertiary)] uppercase">{doc.file_ext}</span>
        </div>

        {isPdf ? (
          <div className="flex items-center gap-2 flex-wrap">
            <div className="inline-flex items-center gap-1">
              <button
                type="button"
                disabled={pageNum <= 1}
                onClick={() => setPageNum((p) => Math.max(1, p - 1))}
                aria-label="上一页"
                className="mf-btn p-1.5 rounded-md hover:bg-[var(--bg-subtle)] disabled:opacity-35 cursor-pointer"
              >
                <ChevronLeft className="w-4 h-4" />
              </button>
              <span className="tabular px-1.5 text-[var(--ink-primary)]">
                {pageNum} / {numPages}
              </span>
              <button
                type="button"
                disabled={pageNum >= numPages}
                onClick={() => setPageNum((p) => Math.min(numPages, p + 1))}
                aria-label="下一页"
                className="mf-btn p-1.5 rounded-md hover:bg-[var(--bg-subtle)] disabled:opacity-35 cursor-pointer"
              >
                <ChevronRight className="w-4 h-4" />
              </button>
            </div>

            <span className="w-px h-4 bg-[var(--line-hairline)]" />

            <div className="inline-flex items-center gap-1">
              <button
                type="button"
                onClick={() => setScale((s) => Math.max(0.75, +(s - 0.25).toFixed(2)))}
                aria-label="缩小"
                className="mf-btn p-1.5 rounded-md hover:bg-[var(--bg-subtle)] cursor-pointer"
              >
                <ZoomOut className="w-4 h-4" />
              </button>
              <span className="tabular w-11 text-center text-[var(--ink-secondary)]">
                {Math.round(scale * 100)}%
              </span>
              <button
                type="button"
                onClick={() => setScale((s) => Math.min(2.5, +(s + 0.25).toFixed(2)))}
                aria-label="放大"
                className="mf-btn p-1.5 rounded-md hover:bg-[var(--bg-subtle)] cursor-pointer"
              >
                <ZoomIn className="w-4 h-4" />
              </button>
              <button
                type="button"
                onClick={() => setRotation((r) => (r + 90) % 360)}
                aria-label="顺时针旋转 90 度"
                className="mf-btn p-1.5 rounded-md hover:bg-[var(--bg-subtle)] cursor-pointer"
              >
                <RotateCw className="w-4 h-4" />
              </button>
            </div>

            <span className="w-px h-4 bg-[var(--line-hairline)]" />

            <div className="mf-segmented" role="radiogroup" aria-label="PDF 选择模式">
              <button
                type="button"
                role="radio"
                aria-pressed={!boxMode}
                onClick={() => {
                  if (!hasTextLayer) {
                    onToast('扫描页无文本层，保持框选模式');
                    return;
                  }
                  setBoxMode(false);
                }}
                className="mf-segmented-item"
              >
                文字划选
              </button>
              <button
                type="button"
                role="radio"
                aria-pressed={boxMode}
                onClick={() => setBoxMode(true)}
                className="mf-segmented-item"
              >
                公式框选
              </button>
            </div>

            {outlineCandidates.length > 0 && (
              <button
                type="button"
                onClick={() => setShowTocModal(true)}
                className="mf-btn inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-md hover:bg-[var(--bg-subtle)] text-[var(--accent-ink)] font-medium cursor-pointer tabular"
              >
                <BookMarked className="w-3.5 h-3.5" /> 书签建章 ({outlineCandidates.length})
              </button>
            )}
          </div>
        ) : doc.file_ext === 'md' ? (
          <div className="mf-segmented" role="radiogroup" aria-label="Markdown 视图模式">
            <button
              type="button"
              role="radio"
              aria-pressed={mdRenderMode === 'rendered'}
              onClick={() => setMdRenderMode('rendered')}
              className="mf-segmented-item"
            >
              公式渲染
            </button>
            <button
              type="button"
              role="radio"
              aria-pressed={mdRenderMode === 'source'}
              onClick={() => setMdRenderMode('source')}
              className="mf-segmented-item"
            >
              源码划选
            </button>
          </div>
        ) : null}

        <div className="flex items-center gap-3">
          <button
            type="button"
            disabled={!selection}
            onClick={() => openActionModal('extract')}
            className="mf-btn text-[var(--ink-secondary)] hover:text-[var(--ink-primary)] disabled:text-[var(--ink-tertiary)] disabled:opacity-70 disabled:cursor-not-allowed cursor-pointer"
          >
            摘录 Alt+X
          </button>
          <button
            type="button"
            disabled={!selection}
            onClick={() => openActionModal('card')}
            className="mf-btn text-[var(--ink-secondary)] hover:text-[var(--ink-primary)] disabled:text-[var(--ink-tertiary)] disabled:opacity-70 disabled:cursor-not-allowed cursor-pointer"
          >
            制卡 Alt+Z
          </button>
          <button
            type="button"
            disabled={!selection}
            onClick={() => openActionModal('companion')}
            className="mf-btn px-3 py-1.5 rounded-md bg-[var(--accent)] hover:bg-[var(--accent-hover)] text-white disabled:bg-[var(--bg-subtle)] disabled:text-[var(--ink-tertiary)] disabled:hover:bg-[var(--bg-subtle)] disabled:cursor-not-allowed font-medium cursor-pointer"
          >
            设为伴读锚点 Alt+Q
          </button>
          <button
            type="button"
            onClick={() => setShowInspector((v) => !v)}
            aria-label={showInspector ? '收起锚点侧栏' : '展开锚点侧栏'}
            className="mf-btn p-1.5 rounded-md hover:bg-[var(--bg-subtle)] text-[var(--ink-secondary)] cursor-pointer"
          >
            {showInspector ? <PanelRightClose className="w-4 h-4" /> : <PanelRightOpen className="w-4 h-4" />}
          </button>
        </div>
      </div>

      {/* Main Gallery Stage + Collapsible Right Margin */}
      <div className="flex-1 flex min-h-0 overflow-hidden">
        <div className="flex-1 overflow-auto p-6 sm:p-8 flex flex-col items-center">
          {loading ? (
            <p className="type-sm text-[var(--ink-secondary)] mt-20">正在离线载入文档...</p>
          ) : missingBlobLocal ? (
            <div className="max-w-md mt-16 p-6 rounded-xl bg-[var(--bg-surface)] border border-[var(--line-hairline)] space-y-4 text-left">
              <h2 className="type-heading text-[var(--ink-primary)]">附件待上传或尚未下载到本机</h2>
              <p className="type-body text-[var(--ink-secondary)]">
                该文档的目录与摘录元数据已同步，但原始文件暂未缓存在本机。你可以继续复习已同步的知识节点，或从自部署同步服务器拉取完整原文件（自动校验 SHA-256）。
              </p>
              <p className="type-sm font-code text-[var(--ink-tertiary)] break-all">
                SHA-256: {doc.blob_sha256.slice(0, 16)}...
              </p>
              <button
                type="button"
                disabled={downloadingBlob}
                onClick={async () => {
                  setDownloadingBlob(true);
                  try {
                    await memoApi.downloadBlob(doc.blob_sha256);
                    onToast('原文件已下载并通过 SHA-256 完整性校验');
                    setReloadSeq((s) => s + 1);
                    onDataChanged();
                  } catch (err) {
                    const msg = err instanceof Error ? err.message : String(err);
                    onToast(
                      msg.includes('REMOTE_BLOB_NOT_UPLOADED_YET')
                        ? '远端尚未收到来源设备上传的原文件，请等待来源设备完成同步'
                        : `下载失败：${msg}`,
                    );
                  } finally {
                    setDownloadingBlob(false);
                  }
                }}
                className="mf-btn px-4 py-2 rounded-lg bg-[var(--accent)] hover:bg-[var(--accent-hover)] text-white type-sm font-medium disabled:bg-[var(--bg-subtle)] disabled:text-[var(--ink-tertiary)] cursor-pointer"
              >
                {downloadingBlob ? '校验下载中...' : '立即拉取原文件'}
              </button>
            </div>
          ) : loadError ? (
            <p className="type-sm text-[var(--danger-ink)] mt-10 max-w-md text-center">{loadError}</p>
          ) : isPdf ? (
            <div className="space-y-4 flex flex-col items-center">
              {!hasTextLayer && (
                <div className="px-4 py-2 rounded-lg bg-[var(--warn-bg)] border border-[var(--warn-line)] type-sm text-[var(--warn-ink)]">
                  当前页无文本层（扫描页），已自动切换为公式框选模式，按住左键拖拽即可裁图。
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
                className={`relative bg-white shadow-[0_8px_30px_rgba(15,23,18,0.12)] ${
                  boxMode ? 'cursor-crosshair select-none' : 'select-text'
                }`}
                style={{ width: viewportDims.w || 'auto', height: viewportDims.h || 'auto' }}
              >
                <canvas ref={canvasRef} className="block" />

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
                        ? 'border-amber-500 bg-amber-400/25'
                        : 'border-[#1b7a43] bg-[#1b7a43]/15'
                    }`}
                  />
                ))}

                {dragStart && dragCurrent && (
                  <div
                    style={{
                      position: 'absolute',
                      left: `${Math.min(dragStart.x, dragCurrent.x)}px`,
                      top: `${Math.min(dragStart.y, dragCurrent.y)}px`,
                      width: `${Math.abs(dragCurrent.x - dragStart.x)}px`,
                      height: `${Math.abs(dragCurrent.y - dragStart.y)}px`,
                    }}
                    className="pointer-events-none border-2 border-dashed border-[#1b7a43] bg-[#1b7a43]/15"
                  />
                )}
              </div>
            </div>
          ) : (
            <div
              className="w-full max-w-4xl rounded-xl border border-[var(--line-hairline)] bg-[var(--bg-surface)] p-7 sm:p-10 shadow-sm"
              onMouseUp={captureTextSelection}
            >
              {doc.file_ext === 'md' && mdRenderMode === 'rendered' ? (
                <MarkdownMath content={plainText} />
              ) : (
                <pre className="type-sm font-code text-[var(--ink-primary)] leading-relaxed whitespace-pre-wrap select-text">
                  {plainText.split('\n').map((line, i) => (
                    <div key={i} className="flex gap-4 hover:bg-[var(--bg-subtle)] px-1 rounded-xs">
                      <span className="select-none text-[var(--ink-tertiary)] tabular w-8 text-right shrink-0">
                        {i + 1}
                      </span>
                      <span className="flex-1">{line || ' '}</span>
                    </div>
                  ))}
                </pre>
              )}
            </div>
          )}
        </div>

        {showInspector && (
          <aside className="w-76 border-l border-[var(--line-hairline)] bg-[var(--bg-surface)] p-5 overflow-y-auto space-y-6 shrink-0">
            {selection && (
              <div className="pb-5 border-b border-[var(--line-hairline)] space-y-3">
                <div className="flex items-center justify-between type-sm">
                  <span className="font-semibold text-[var(--accent-ink)]">
                    已捕获{selection.mode === 'box' ? '公式框选' : '划选文本'}
                  </span>
                  <button
                    type="button"
                    onClick={() => setSelection(null)}
                    className="text-[var(--ink-tertiary)] hover:text-[var(--ink-primary)] cursor-pointer"
                  >
                    清除
                  </button>
                </div>
                {selection.cropPngBase64 && (
                  <img
                    src={`data:image/png;base64,${selection.cropPngBase64}`}
                    alt="公式裁图预览"
                    className="w-full rounded border border-[var(--line-hairline)] bg-white max-h-40 object-contain"
                  />
                )}
                {selection.selectedText && (
                  <p className="type-sm text-[var(--ink-primary)] line-clamp-4 bg-[var(--bg-subtle)] p-2.5 rounded-md">
                    {selection.selectedText}
                  </p>
                )}
                <div className="flex items-center gap-3 type-sm">
                  <button
                    type="button"
                    onClick={() => openActionModal('extract')}
                    className="mf-btn text-[var(--ink-primary)] font-medium hover:underline cursor-pointer"
                  >
                    摘录
                  </button>
                  <button
                    type="button"
                    onClick={() => openActionModal('card')}
                    className="mf-btn text-[var(--ink-primary)] font-medium hover:underline cursor-pointer"
                  >
                    制卡
                  </button>
                  <button
                    type="button"
                    onClick={() => openActionModal('companion')}
                    className="mf-btn text-[var(--accent-ink)] font-semibold hover:underline cursor-pointer"
                  >
                    伴读
                  </button>
                </div>
              </div>
            )}

            <div className="space-y-3">
              <h2 className="type-heading tabular">
                {isPdf ? `第 ${pageNum} 页锚点` : '文档锚点'} ({anchors.length})
              </h2>
              {anchors.length === 0 ? (
                <p className="type-sm text-[var(--ink-secondary)]">
                  划选文本或按 Alt+B 框选公式后，可保存为溯源概念、闪卡或本机伴读锚点。
                </p>
              ) : (
                <div className="divide-y divide-[var(--line-hairline)]">
                  {anchors.map((a) => (
                    <div key={a.id} className="py-3.5 space-y-2 type-sm">
                      <div className="flex items-center justify-between text-[var(--ink-secondary)] tabular">
                        <span>{a.page_number ? `第 ${a.page_number} 页` : '文本偏移'}</span>
                        <button
                          type="button"
                          onClick={() => {
                            const textToCopy = `[MemoFlow ${doc.title}${a.page_number ? ` P.${a.page_number}` : ''}]\n${a.selected_text || '(公式裁图)'}\n${a.user_question ? `问题：${a.user_question}` : ''}`;
                            void navigator.clipboard.writeText(textToCopy);
                            onToast('已复制锚点上下文');
                          }}
                          className="inline-flex items-center gap-1 text-[var(--accent-ink)] hover:underline cursor-pointer"
                        >
                          <Copy className="w-3.5 h-3.5" /> 复制
                        </button>
                      </div>
                      {a.crop_blob_sha256 && cropPreviews[a.crop_blob_sha256] && (
                        <img
                          src={cropPreviews[a.crop_blob_sha256]}
                          alt="保存的公式裁图"
                          className="w-full rounded border border-[var(--line-hairline)] bg-white max-h-32 object-contain"
                        />
                      )}
                      {a.selected_text && (
                        <p className="text-[var(--ink-primary)] line-clamp-3">{a.selected_text}</p>
                      )}
                      {a.user_question && (
                        <p className="text-[var(--accent-ink)]">问题：{a.user_question}</p>
                      )}
                    </div>
                  ))}
                </div>
              )}
            </div>
          </aside>
        )}
      </div>

      {/* Action Modal */}
      {actionModal && selection && (
        <div
          className="fixed inset-0 z-50 bg-black/40 backdrop-blur-[2px] flex items-center justify-center p-4"
          onClick={() => setActionModal(null)}
        >
          <div
            className="mf-reveal w-full max-w-lg rounded-xl border border-[var(--line-strong)] bg-[var(--bg-surface)] p-6 space-y-4 shadow-2xl"
            onClick={(e) => e.stopPropagation()}
          >
            <h2 className="type-heading">
              {actionModal === 'extract'
                ? '摘录为溯源概念切片'
                : actionModal === 'card'
                  ? '手工制作原子闪卡'
                  : '确认授权本机伴读锚点'}
            </h2>

            {selection.cropPngBase64 && (
              <div className="rounded-lg border border-[var(--line-hairline)] bg-white p-2 flex justify-center">
                <img
                  src={`data:image/png;base64,${selection.cropPngBase64}`}
                  alt="即将保存的公式裁图"
                  className="max-h-40 object-contain"
                />
              </div>
            )}

            {actionModal === 'companion' ? (
              <div className="space-y-3 type-sm">
                <p className="text-[var(--ink-secondary)]">
                  将仅共享《{doc.title}》{selection.pageNumber ? `第 ${selection.pageNumber} 页` : ''}的当前选区
                  {selection.cropPngBase64 ? '与该公式裁图' : ''}（不发送整本 PDF）。
                </p>
                <textarea
                  rows={3}
                  value={modalQuestion}
                  onChange={(e) => setModalQuestion(e.target.value)}
                  placeholder="补充你的卡壳点或具体疑问（可选）"
                  className="w-full rounded-lg bg-[var(--bg-canvas)] border border-[var(--line-strong)] px-3 py-2.5 type-body text-[var(--ink-primary)] focus:outline-none focus:border-[var(--accent)]"
                />
              </div>
            ) : (
              <div className="space-y-3 type-sm">
                <div className="grid grid-cols-2 gap-3">
                  <select
                    value={modalTrackId}
                    onChange={(e) => setModalTrackId(e.target.value)}
                    className="rounded-lg bg-[var(--bg-canvas)] border border-[var(--line-strong)] px-3 py-2 text-[var(--ink-primary)]"
                  >
                    {tracks.map((t) => (
                      <option key={t.id} value={t.id}>
                        {t.name}
                      </option>
                    ))}
                  </select>
                  <select
                    value={modalChapterId}
                    onChange={(e) => setModalChapterId(e.target.value)}
                    className="rounded-lg bg-[var(--bg-canvas)] border border-[var(--line-strong)] px-3 py-2 text-[var(--ink-primary)]"
                  >
                    <option value="">未指定章节</option>
                    {trackChapters.map((c) => (
                      <option key={c.id} value={c.id}>
                        {c.title}
                      </option>
                    ))}
                  </select>
                </div>
                <input
                  value={modalTitle}
                  onChange={(e) => setModalTitle(e.target.value)}
                  placeholder="标题"
                  className="w-full rounded-lg bg-[var(--bg-canvas)] border border-[var(--line-strong)] px-3 py-2 type-body text-[var(--ink-primary)]"
                />
                <textarea
                  rows={4}
                  value={modalContent}
                  onChange={(e) => setModalContent(e.target.value)}
                  className="w-full rounded-lg bg-[var(--bg-canvas)] border border-[var(--line-strong)] px-3 py-2 font-code text-[var(--ink-primary)]"
                />
                {actionModal === 'card' && (
                  <textarea
                    rows={3}
                    value={modalAnswer}
                    onChange={(e) => setModalAnswer(e.target.value)}
                    placeholder="标准答案"
                    className="w-full rounded-lg bg-[var(--bg-canvas)] border border-[var(--line-strong)] px-3 py-2 font-code text-[var(--ink-primary)]"
                  />
                )}
              </div>
            )}

            <div className="flex justify-end gap-2 pt-1">
              <button
                type="button"
                onClick={() => setActionModal(null)}
                className="mf-btn px-4 py-2 rounded-lg text-[var(--ink-secondary)] hover:bg-[var(--bg-subtle)] type-sm cursor-pointer"
              >
                取消
              </button>
              <button
                type="button"
                disabled={submitting}
                onClick={() => void handleConfirmAction()}
                className="mf-btn px-4 py-2 rounded-lg bg-[var(--accent)] hover:bg-[var(--accent-hover)] disabled:opacity-40 text-white type-sm font-medium cursor-pointer"
              >
                {submitting ? '提交中...' : actionModal === 'companion' ? '授权并设为伴读锚点' : '确认保存'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* TOC Modal */}
      {showTocModal && (
        <div
          className="fixed inset-0 z-50 bg-black/40 backdrop-blur-[2px] flex items-center justify-center p-4"
          onClick={() => setShowTocModal(false)}
        >
          <div
            className="mf-reveal w-full max-w-xl rounded-xl border border-[var(--line-strong)] bg-[var(--bg-surface)] p-6 space-y-4 shadow-2xl"
            onClick={(e) => e.stopPropagation()}
          >
            <h2 className="type-heading">预览 PDF 书签目录并建章</h2>
            <select
              value={modalTrackId}
              onChange={(e) => setModalTrackId(e.target.value)}
              className="w-full rounded-lg bg-[var(--bg-canvas)] border border-[var(--line-strong)] px-3 py-2 type-sm text-[var(--ink-primary)]"
            >
              {tracks.map((t) => (
                <option key={t.id} value={t.id}>
                  {t.name}
                </option>
              ))}
            </select>
            <div className="max-h-72 overflow-y-auto divide-y divide-[var(--line-hairline)] border-t border-b border-[var(--line-hairline)]">
              {outlineCandidates.map((c, idx) => (
                <div key={idx} className="flex items-center gap-2.5 py-2.5 type-sm">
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
                    className="flex-1 bg-transparent text-[var(--ink-primary)] focus:outline-none"
                  />
                  <span className="text-[var(--ink-tertiary)]">页</span>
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
                    className="w-14 bg-[var(--bg-canvas)] border border-[var(--line-strong)] rounded px-1.5 py-1 text-center tabular text-[var(--ink-primary)]"
                  />
                  <span className="text-[var(--ink-tertiary)]">~</span>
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
                    className="w-14 bg-[var(--bg-canvas)] border border-[var(--line-strong)] rounded px-1.5 py-1 text-center tabular text-[var(--ink-primary)]"
                  />
                </div>
              ))}
            </div>
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setShowTocModal(false)}
                className="mf-btn px-4 py-2 rounded-lg text-[var(--ink-secondary)] hover:bg-[var(--bg-subtle)] type-sm cursor-pointer"
              >
                取消
              </button>
              <button
                type="button"
                disabled={submitting}
                onClick={() => void handleImportToc()}
                className="mf-btn px-4 py-2 rounded-lg bg-[var(--accent)] hover:bg-[var(--accent-hover)] text-white type-sm font-medium cursor-pointer"
              >
                确认建章
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
