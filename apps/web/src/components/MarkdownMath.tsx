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
    const raw = displayMode ? `$$${tex}$$` : `$${tex}$`;
    return `<code style="background:var(--warn-bg);color:var(--warn-ink);border:1px solid var(--warn-line)" title="公式解析失败，保留原文">${escapeHtml(raw)}</code>`;
  }
}

export function MarkdownMath({ content, revealCloze = true, className = '' }: MarkdownMathProps) {
  const html = useMemo(() => {
    const placeholders: string[] = [];
    const hold = (snippet: string) => {
      const idx = placeholders.length;
      placeholders.push(snippet);
      return `@@MEMOFLOW_PH_${idx}@@`;
    };

    let safe = content.replaceAll('<', '&lt;').replaceAll('>', '&gt;');

    safe = safe.replace(/```([a-zA-Z0-9_+-]*)\n([\s\S]*?)```/g, (_m, lang: string, code: string) => {
      const label = lang
        ? `<div style="font-size:13px;color:var(--ink-tertiary);margin-bottom:6px">${escapeHtml(lang)}</div>`
        : '';
      return hold(`<pre>${label}<code>${code}</code></pre>`);
    });

    safe = safe.replace(/`([^`\n]+)`/g, (_m, code: string) => hold(`<code>${code}</code>`));

    const replaceMath = (input: string) =>
      input
        .replace(/\$\$([\s\S]+?)\$\$/g, (_m, tex: string) =>
          hold(
            `<div style="margin:12px 0;overflow-x:auto">${renderLatexSafe(
              tex.replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&amp;', '&'),
              true,
            )}</div>`,
          ),
        )
        .replace(/\$([^$\n]+?)\$/g, (_m, tex: string) =>
          hold(
            renderLatexSafe(
              tex.replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&amp;', '&'),
              false,
            ),
          ),
        );

    safe = safe.replace(/\{\{c\d+::([\s\S]*?)\}\}/g, (_m, inner: string) => {
      if (revealCloze) {
        const innerWithMath = replaceMath(inner);
        return hold(
          `<span style="padding:1px 6px;border-radius:4px;background:var(--accent-tint);color:var(--accent-ink);font-weight:600">${innerWithMath}</span>`,
        );
      }
      return hold(
        `<span style="padding:1px 8px;border-radius:4px;background:var(--bg-subtle);color:var(--accent-ink);font-weight:500">[ 留空 ]</span>`,
      );
    });

    safe = replaceMath(safe);

    const renderer = new marked.Renderer();
    renderer.image = ({ text }) =>
      `<span style="color:var(--ink-tertiary)">[已拦截外部图片：${escapeHtml(text || 'image')}]</span>`;
    renderer.link = ({ href, text }) => {
      const cleanHref = (href ?? '').trim();
      if (/^https?:\/\//i.test(cleanHref)) {
        return `<span style="color:var(--accent);text-decoration:underline;text-underline-offset:3px" title="${escapeHtml(cleanHref)}">${text}</span>`;
      }
      return `<span>${text}</span>`;
    };

    let rendered = marked.parse(safe, {
      gfm: true,
      breaks: true,
      renderer,
      async: false,
    }) as string;

    for (let i = placeholders.length - 1; i >= 0; i--) {
      rendered = rendered.replaceAll(`@@MEMOFLOW_PH_${i}@@`, placeholders[i]!);
    }
    return rendered;
  }, [content, revealCloze]);

  return <div className={`memo-prose space-y-2.5 ${className}`} dangerouslySetInnerHTML={{ __html: html }} />;
}
