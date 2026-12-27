import { memo, useState } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { Check, Copy } from 'lucide-react';

export const MarkdownView = memo(function MarkdownView({ content }: { content: string }) {
  return (
    <div className="nova-prose">
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        components={{
          a: ({ href, children }) => {
            const safeHref = href && /^https?:\/\//i.test(href) ? href : undefined;
            return (
              <a href={safeHref} target="_blank" rel="noopener noreferrer">
                {children}
              </a>
            );
          },
          pre: ({ children }) => <CodeBlockWrapper>{children}</CodeBlockWrapper>,
        }}
      >
        {content}
      </ReactMarkdown>
    </div>
  );
});

const CodeBlockWrapper = memo(function CodeBlockWrapper({ children }: { children: React.ReactNode }) {
  const [copied, setCopied] = useState(false);

  const extractText = (node: React.ReactNode): string => {
    if (typeof node === 'string') return node;
    if (Array.isArray(node)) return node.map(extractText).join('');
    if (node && typeof node === 'object' && 'props' in node) {
      const el = node as { props?: { children?: React.ReactNode } };
      return extractText(el.props?.children);
    }
    return '';
  };

  const handleCopy = async () => {
    const text = extractText(children);
    await navigator.clipboard.writeText(text).catch(() => {});
    setCopied(true);
    setTimeout(() => setCopied(false), 1800);
  };

  return (
    <div className="relative group">
      <button
        type="button"
        onClick={handleCopy}
        className="absolute right-2.5 top-2.5 inline-flex items-center gap-1 rounded-md border border-white/10 bg-[#141420] px-2 py-1 text-xs text-[#c4c4d8] opacity-0 group-hover:opacity-100 focus:opacity-100 hover:text-white transition-all"
      >
        {copied ? <Check className="h-3 w-3 text-emerald-400" /> : <Copy className="h-3 w-3" />}
        {copied ? 'Copied' : 'Copy'}
      </button>
      <pre>{children}</pre>
    </div>
  );
});
