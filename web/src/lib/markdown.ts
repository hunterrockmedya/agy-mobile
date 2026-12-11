import { marked } from 'marked';
import DOMPurify from 'dompurify';

marked.setOptions({
  breaks: true,
  gfm: true,
});

const MARKDOWN_CACHE_LIMIT = 200;
const markdownCache = new Map<string, string>();

export function renderSafeMarkdown(raw: string): string {
  if (!raw) return '';
  const cached = markdownCache.get(raw);
  if (cached !== undefined) {
    markdownCache.delete(raw);
    markdownCache.set(raw, cached);
    return cached;
  }

  const html = marked.parse(raw, { async: false }) as string;
  const clean = DOMPurify.sanitize(html);
  if (markdownCache.size >= MARKDOWN_CACHE_LIMIT) {
    const oldestKey = markdownCache.keys().next().value;
    if (oldestKey !== undefined) {
      markdownCache.delete(oldestKey);
    }
  }
  markdownCache.set(raw, clean);
  return clean;
}
