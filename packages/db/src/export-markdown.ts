import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import type { MemoFlowStore, NodeLinkRow, NodeRow } from './store.js';

export interface ReadableExportFile {
  relPath: string;
  content: string;
}

export interface ReadableMarkdownExportPackage {
  exportedAt: number;
  stats: {
    tracks: number;
    chapters: number;
    documents: number;
    nodes: number;
    reviewLogs: number;
    filesCount: number;
  };
  files: ReadableExportFile[];
}

function sanitizeSegment(raw: string, fallback: string): string {
  const cleaned = raw
    .trim()
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, '-')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 48);
  return cleaned || fallback;
}

function yamlEscape(val: string): string {
  return JSON.stringify(val);
}

/**
 * Generates an Obsidian / standard Markdown readable archive + structured JSON bundle.
 * Strictly excludes tokens, secrets, local absolute host paths, and internal `rid`.
 * Note (Section 6.4): Intended for portable reading/migration; does NOT replace consistent VACUUM INTO + Blob backups.
 */
export function buildReadableMarkdownExport(store: MemoFlowStore): ReadableMarkdownExportPackage {
  const exportedAt = Date.now();
  const bundle = store.exportReadableBundle();
  const tracks = bundle.tracks;
  const chapters = bundle.chapters as Array<{
    id: string;
    track_id: string;
    title: string;
    parent_chapter_id: string | null;
    sort_order: number;
    document_id: string | null;
    page_start: number | null;
    page_end: number | null;
  }>;
  const documents = bundle.documents;
  const nodes = bundle.nodes as unknown as NodeRow[];
  const links = bundle.links as unknown as NodeLinkRow[];
  const reviewLogs = bundle.reviewLogs as Array<Record<string, unknown>>;

  const nodeTitleMap = new Map(nodes.map((n) => [n.id, n.title]));
  const chapterTitleMap = new Map(chapters.map((c) => [c.id, c.title]));
  const docTitleMap = new Map(documents.map((d) => [d.id, d.title]));
  const anchors = store.listAnchors();
  const anchorMap = new Map(anchors.map((a) => [a.id, a]));

  const files: ReadableExportFile[] = [];

  // 1. Root README.md
  const readmeLines: string[] = [
    '# MemoFlow 可读知识库导出',
    '',
    `- 导出时间：${new Date(exportedAt).toISOString()}`,
    `- 学科数：${tracks.length}`,
    `- 章节数：${chapters.length}`,
    `- 文档数：${documents.length}`,
    `- 知识节点数：${nodes.length}（概念切片 / 实践习题 / 原子闪卡）`,
    `- 复习记录数：${reviewLogs.length}`,
    `- 学习日配置：时区 \`${bundle.settings.studyTz}\`，凌晨 \`${bundle.settings.cutoffHour}:00\` 切分，每日保底 \`${bundle.settings.dailyStreakTarget}\` 分`,
    '',
    '> **重要提示**：本目录为通用可读 Markdown / JSON 迁移导出，适合在 Obsidian、Typora 或任意文本编辑器中查阅，不含原始 PDF 二进制、令牌与本机绝对路径。**请勿将其替代“完整一致备份（VACUUM INTO + Blob）”作为灾后恢复依据。**',
    '',
    '## 学科目录',
    '',
  ];
  for (const t of tracks) {
    const slugDir = sanitizeSegment(t.slug || t.name, t.id);
    readmeLines.push(
      `- [${t.name}](tracks/${slugDir}/index.md)（概念 ${t.stats.topicsDone}/${t.stats.topicsTotal}，习题 ${t.stats.exercisesActive}，闪卡 ${t.stats.itemsActive}，文档 ${t.stats.documentsCount}）`,
    );
  }
  files.push({ relPath: 'README.md', content: `${readmeLines.join('\n')}\n` });

  // 2. Structured JSON (strip local internal rid)
  const sanitizedBundle = {
    ...bundle,
    nodes: nodes.map(({ rid: _rid, ...rest }) => rest),
  };
  files.push({
    relPath: 'memoflow-export.json',
    content: JSON.stringify(sanitizedBundle, null, 2),
  });

  // 3. Per-track folder with index.md and individual Markdown notes
  for (const t of tracks) {
    const slugDir = sanitizeSegment(t.slug || t.name, t.id);
    const trackChapters = chapters.filter((c) => c.track_id === t.id);
    const trackDocs = documents.filter((d) => d.track_id === t.id);
    const trackNodes = nodes.filter((n) => n.track_id === t.id);

    const idxLines: string[] = [
      `# ${t.name}`,
      '',
      t.description ? `${t.description}\n` : '',
      `- 标识：\`${t.slug}\` · 默认优先级：${t.default_priority}`,
      '',
    ];

    if (trackDocs.length > 0) {
      idxLines.push('## 关联教材与文档', '');
      for (const d of trackDocs) {
        idxLines.push(`- **${d.title}** (\`.${d.file_ext}\`, ${d.total_pages} 页, SHA-256 前缀 \`${d.blob_sha256.slice(0, 12)}\`)`);
      }
      idxLines.push('');
    }

    if (trackChapters.length > 0) {
      idxLines.push('## 章节结构', '');
      for (const c of trackChapters) {
        const range = c.page_start && c.page_end ? `（p.${c.page_start}–${c.page_end}）` : '';
        idxLines.push(`- ${c.title}${range}`);
      }
      idxLines.push('');
    }

    idxLines.push('## 知识节点', '');
    for (const n of trackNodes) {
      const fileName = `${n.type}-${sanitizeSegment(n.title, n.id)}-${n.id.slice(-6)}.md`;
      idxLines.push(`- [${n.title}](${fileName}) — \`${n.type}\` / \`${n.status}\` · P${n.priority}`);

      const tags: string[] = (() => {
        try {
          return JSON.parse(n.tags_json) as string[];
        } catch {
          return [];
        }
      })();
      const prereqs = links.filter((l) => l.to_node_id === n.id && l.relation === 'prerequisite');
      const wrongCauses = links.filter((l) => l.from_node_id === n.id && l.relation === 'wrong_cause');
      const originAnchor = n.origin_anchor_id ? anchorMap.get(n.origin_anchor_id) : undefined;

      const noteLines: string[] = [
        '---',
        `id: ${yamlEscape(n.id)}`,
        `type: ${yamlEscape(n.type)}`,
        `track: ${yamlEscape(t.name)}`,
        `status: ${yamlEscape(n.status)}`,
        `priority: ${n.priority}`,
        `reps: ${n.reps}`,
        `lapses: ${n.lapses}`,
        ...(n.chapter_id && chapterTitleMap.has(n.chapter_id)
          ? [`chapter: ${yamlEscape(chapterTitleMap.get(n.chapter_id)!)}`]
          : []),
        ...(n.source_code_ref ? [`source_code_ref: ${yamlEscape(n.source_code_ref)}`] : []),
        ...(tags.length > 0 ? [`tags: [${tags.map(yamlEscape).join(', ')}]`] : []),
        `created_at: ${yamlEscape(new Date(n.created_at).toISOString())}`,
        '---',
        '',
        `# ${n.title}`,
        '',
        n.content_md.trim() || '_（无正文内容）_',
        '',
      ];

      if (n.answer_md.trim()) {
        noteLines.push('## 参考答案与题解', '', n.answer_md.trim(), '');
      }

      if (originAnchor) {
        const docName = docTitleMap.get(originAnchor.document_id) ?? originAnchor.document_id;
        noteLines.push(
          '## 溯源摘录锚点',
          '',
          `- 来源文档：${docName}${originAnchor.page_number ? `（第 ${originAnchor.page_number} 页）` : ''}`,
          ...(originAnchor.selected_text ? [`- 摘录原文：> ${originAnchor.selected_text.replaceAll('\n', ' ')}`] : []),
          ...(originAnchor.user_question ? [`- 提问记录：${originAnchor.user_question}`] : []),
          '',
        );
      }

      if (prereqs.length > 0) {
        noteLines.push('## 前置概念依赖', '');
        for (const l of prereqs) {
          noteLines.push(`- ${nodeTitleMap.get(l.from_node_id) ?? l.from_node_id}`);
        }
        noteLines.push('');
      }

      if (wrongCauses.length > 0) {
        noteLines.push('## 错因反溯概念', '');
        for (const l of wrongCauses) {
          noteLines.push(`- ${nodeTitleMap.get(l.to_node_id) ?? l.to_node_id}${l.note ? `：${l.note}` : ''}`);
        }
        noteLines.push('');
      }

      files.push({
        relPath: `tracks/${slugDir}/${fileName}`,
        content: `${noteLines.join('\n')}\n`,
      });
    }

    files.push({
      relPath: `tracks/${slugDir}/index.md`,
      content: `${idxLines.join('\n')}\n`,
    });
  }

  return {
    exportedAt,
    stats: {
      tracks: tracks.length,
      chapters: chapters.length,
      documents: documents.length,
      nodes: nodes.length,
      reviewLogs: reviewLogs.length,
      filesCount: files.length,
    },
    files,
  };
}

/**
 * Writes the readable Markdown + JSON export package into a destination folder on disk.
 */
export function writeReadableMarkdownExport(
  store: MemoFlowStore,
  destDir: string,
): { destDir: string; exportedAt: number; stats: ReadableMarkdownExportPackage['stats'] } {
  const absDest = resolve(destDir);
  mkdirSync(absDest, { recursive: true });
  const pkg = buildReadableMarkdownExport(store);

  for (const file of pkg.files) {
    const outPath = resolve(absDest, file.relPath);
    if (!outPath.startsWith(absDest)) {
      throw new Error(`Refusing unsafe relative export path '${file.relPath}'`);
    }
    mkdirSync(dirname(outPath), { recursive: true });
    writeFileSync(outPath, file.content, 'utf8');
  }

  return {
    destDir: absDest,
    exportedAt: pkg.exportedAt,
    stats: pkg.stats,
  };
}
