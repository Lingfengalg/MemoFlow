import { useMemo } from 'react';
import katex from 'katex';
import { marked } from 'marked';

interface MarkdownMathProps {
  content: string;
  revealCloze?: boolean;
  className?: string;
}

function escapeHtml(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function renderLatexSafe(tex: string, displayMode: boolean): string {
  try {
    return katex.renderToString(tex.trim(), {
      displayMode,
      throwOnError: true,
      strict: 'ignore',
      trust: false,
    });
  } catch {
    // Section 8.1: preserve copyable raw LaTeX on parse failure, never blank the page
    const raw = displayMode ? `$$${tex}$$` : `$${tex}$`;
    return `<code class="px-1.5 py-0.5 rounded bg-amber-950/70 text-amber-300 border border-amber-700/50 text-xs font-mono" title="公式解析失败，保留原文">${escapeHtml(raw)}</code>`;
  }
}

/**
 * Renders Markdown + KaTeX math + Cloze blanks safely:
 * - Strips raw HTML tags (no script execution, no arbitrary HTML injection)
 * - Blocks external image loading & javascript: links
 */
export function MarkdownMath({ content, revealCloze = true, className = '' }: MarkdownMathProps) {
  const html = useMemo(() => {
    const placeholders: string[] = [];
    const hold = (snippet: string) => {
      const idx = placeholders.length;
      placeholders.push(snippet);
      return `@@MEMOFLOW_PH_${idx}@@`;
    };

    // 1. Escape raw HTML angle brackets before Markdown parsing so imported content cannot inject arbitrary HTML
    let safe = content.replaceAll('<', '&lt;').replaceAll('>', '&gt;');

    // 2. Preserve fenced code blocks before math replacement so $ inside code is untouched
    safe = safe.replace(/```([a-zA-Z0-9_+-]*)\n([\s\S]*?)```/g, (_m, lang: string, code: string) => {
      const label = lang ? `<div class="text-[10px] uppercase tracking-wider text-slate-400 mb-1 font-mono">${escapeHtml(lang)}</div>` : '';
      return hold(
        `<pre class="my-2 p-3 rounded-lg bg-slate-950 border border-slate-800 overflow-x-auto text-xs font-mono text-emerald-200 leading-relaxed">${label}<code>${code}</code></pre>`,
      );
    });

    // 3. Preserve inline code spans
    safe = safe.replace(/`([^`\n]+)`/g, (_m, code: string) =>
      hold(`<code class="px-1.5 py-0.5 rounded bg-slate-800/90 text-emerald-300 font-mono text-[0.88em]">${code}</code>`),
    );

    // 4. Cloze syntax {{c1::answer}}
    safe = safe.replace(/\{\{c\d+::([\s\S]*?)\}\}/g, (_m, inner: string) => {
      if (revealCloze) {
        return hold(`<span class="px-1.5 py-0.5 rounded bg-emerald-900/60 border border-emerald-500/50 text-emerald-200 font-medium">${inner}</span>`);
      }
      return hold(`<span class="px-2 py-0.5 rounded bg-slate-800 border border-emerald-500/40 text-emerald-400 font-mono text-xs">[ ... ]</span>`);
    });

    // 5. Display math $$...$$
    safe = safe.replace(/\$\$([\s\S]+?)\$\$/g, (_m, tex: string) =>
      hold(`<div class="my-2 overflow-x-auto">${renderLatexSafe(tex.replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&amp;', '&'), true)}</div>`),
    );

    // 6. Inline math $...$
    safe = safe.replace(/\$([^$\n]+?)\$/g, (_m, tex: string) =>
      hold(renderLatexSafe(tex.replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&amp;', '&'), false)),
    );

    // 7. Parse remaining Markdown with external image/link restrictions
    const renderer = new marked.Renderer();
    renderer.image = ({ text }) =>
      `<span class="inline-block px-2 py-0.5 rounded bg-slate-800 text-slate-400 text-xs">[外部图片已阻止: ${escapeHtml(text || 'image')}]</span>`;
    renderer.link = ({ href, text }) => {
      const cleanHref = (href ?? '').trim();
      if (/^https?:\/\//i.test(cleanHref)) {
        return `<span class="text-emerald-400 underline decoration-dotted" title="${escapeHtml(cleanHref)}">${text}</span>`;
      }
      return `<span>${text}</span>`;
    };

    let rendered = marked.parse(safe, {
      gfm: true,
      breaks: true,
      renderer,
      async: false,
    }) as string;

    // 8. Restore protected placeholders
    for (let i = 0; i < placeholders.length; i++) {
      rendered = rendered.replaceAll(`@@MEMOFLOW_PH_${i}@@`, placeholders[i]!);
    }
    return rendered;
  }, [content, revealCloze]);

  return (
    <div
      className={`memo-prose text-sm leading-relaxed text-slate-200 space-y-2 ${className}`}
      dangerouslySetInnerHTML={{ __html: html }}
    />
  );
}
