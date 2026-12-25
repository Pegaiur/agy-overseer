// packages/ui/src/components/SafeMarkdown.tsx — 消费 markdown-ast.ts 的零 HTML 注入纯 JSX Markdown 渲染器

import { Fragment, useMemo, useState, type ReactNode } from 'react';
import {
  parseMarkdownAst,
  type MarkdownBlockNode,
  type MarkdownInlineNode,
  type ParseMarkdownAstOptions,
} from '../markdown-ast.ts';
import { copyPlainText } from './live-clock.tsx';

export interface SafeMarkdownProps {
  readonly source: string;
  readonly options?: ParseMarkdownAstOptions;
  readonly className?: string;
}

function renderInlineNodes(nodes: readonly MarkdownInlineNode[], keyPrefix: string): ReactNode {
  return nodes.map((node, idx) => {
    const key = `${keyPrefix}-i${idx}`;
    switch (node.kind) {
      case 'text':
        return <Fragment key={key}>{node.text}</Fragment>;
      case 'code':
        return (
          <code key={key} className="ov-md-code">
            {node.code}
          </code>
        );
      case 'strong':
        return <strong key={key}>{renderInlineNodes(node.children, key)}</strong>;
      case 'em':
        return <em key={key}>{renderInlineNodes(node.children, key)}</em>;
      case 'del':
        return <del key={key}>{renderInlineNodes(node.children, key)}</del>;
      case 'link':
        return (
          <a
            key={key}
            className="ov-md-link"
            href={node.href}
            target="_blank"
            rel="noopener noreferrer"
          >
            {renderInlineNodes(node.children, key)}
          </a>
        );
    }
  });
}

function CodeBlockCard({ lang, code }: { readonly lang: string; readonly code: string }) {
  const [copied, setCopied] = useState(false);

  const handleCopy = (): void => {
    void copyPlainText(code).then((ok) => {
      if (!ok) return;
      setCopied(true);
      setTimeout(() => setCopied(false), 1_600);
    });
  };

  return (
    <div className="ov-code-card">
      <div className="ov-code-head">
        <span className="ov-mono">{lang || 'text'}</span>
        <button type="button" className="ov-link-btn" onClick={handleCopy}>
          {copied ? '已复制' : '复制'}
        </button>
      </div>
      <pre className="ov-code-pre">
        <code
          className={lang ? `ov-md-code-block lang-${lang}` : 'ov-md-code-block'}
          data-lang={lang || undefined}
        >
          {code}
        </code>
      </pre>
    </div>
  );
}

function renderHeading(
  level: 1 | 2 | 3 | 4 | 5 | 6,
  children: readonly MarkdownInlineNode[],
  key: string,
): ReactNode {
  const content = renderInlineNodes(children, key);
  const cls = `ov-md-h ov-md-h${level}`;
  switch (level) {
    case 1:
      return <h1 key={key} className={cls}>{content}</h1>;
    case 2:
      return <h2 key={key} className={cls}>{content}</h2>;
    case 3:
      return <h3 key={key} className={cls}>{content}</h3>;
    case 4:
      return <h4 key={key} className={cls}>{content}</h4>;
    case 5:
      return <h5 key={key} className={cls}>{content}</h5>;
    case 6:
      return <h6 key={key} className={cls}>{content}</h6>;
  }
}

function renderBlockNode(node: MarkdownBlockNode, key: string): ReactNode {
  switch (node.kind) {
    case 'heading':
      return renderHeading(node.level, node.children, key);
    case 'paragraph':
      return (
        <p key={key} className="ov-md-p">
          {renderInlineNodes(node.children, key)}
        </p>
      );
    case 'hr':
      return <hr key={key} className="ov-md-hr" />;
    case 'code_block':
      return <CodeBlockCard key={key} lang={node.lang} code={node.code} />;
    case 'blockquote':
      return (
        <blockquote key={key} className="ov-md-quote">
          {node.children.map((child, idx) => renderBlockNode(child, `${key}-q${idx}`))}
        </blockquote>
      );
    case 'list': {
      const ListTag = node.ordered ? 'ol' : 'ul';
      return (
        <ListTag
          key={key}
          className="ov-md-list"
          start={node.ordered && node.start > 1 ? node.start : undefined}
        >
          {node.items.map((item, idx) => {
            const itemKey = `${key}-li${idx}`;
            const isTask = item.checked !== null;
            return (
              <li key={itemKey} className={isTask ? 'ov-md-task-item' : undefined}>
                {isTask ? (
                  <input
                    type="checkbox"
                    className="ov-md-task-box"
                    checked={item.checked === true}
                    readOnly
                    disabled
                    aria-label={item.checked ? '已完成任务项' : '未完成任务项'}
                  />
                ) : null}
                <span>{renderInlineNodes(item.children, itemKey)}</span>
              </li>
            );
          })}
        </ListTag>
      );
    }
    case 'table':
      return (
        <div key={key} className="ov-md-table-wrap">
          <table className="ov-md-table">
            <thead>
              <tr>
                {node.header.map((cell, cIdx) => {
                  const align = node.alignments[cIdx] ?? undefined;
                  return (
                    <th key={`${key}-th${cIdx}`} style={align ? { textAlign: align } : undefined}>
                      {renderInlineNodes(cell, `${key}-th${cIdx}`)}
                    </th>
                  );
                })}
              </tr>
            </thead>
            <tbody>
              {node.rows.map((row, rIdx) => (
                <tr key={`${key}-tr${rIdx}`}>
                  {row.map((cell, cIdx) => {
                    const align = node.alignments[cIdx] ?? undefined;
                    return (
                      <td
                        key={`${key}-td${rIdx}-${cIdx}`}
                        style={align ? { textAlign: align } : undefined}
                      >
                        {renderInlineNodes(cell, `${key}-td${rIdx}-${cIdx}`)}
                      </td>
                    );
                  })}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      );
  }
}

export function SafeMarkdown({ source, options, className }: SafeMarkdownProps) {
  const maxChars = options?.maxChars;
  const maxNodes = options?.maxNodes;
  const parsed = useMemo(
    () => parseMarkdownAst(source, { maxChars, maxNodes }),
    [source, maxChars, maxNodes],
  );

  if (parsed.truncated) {
    return (
      <div
        className={`ov-markdown ov-md-fallback${className ? ` ${className}` : ''}`}
        data-md-fallback={parsed.reason ?? 'truncated'}
      >
        <div className="ov-banner ov-banner-warn">
          内容超出安全渲染上限（{parsed.reason === 'char_limit' ? '字符数超限' : 'AST 节点超限'}
          ），已安全降级为纯文本展示。
        </div>
        <pre className="ov-md-plain">{parsed.fallbackText ?? source}</pre>
      </div>
    );
  }

  return (
    <div className={`ov-markdown${className ? ` ${className}` : ''}`}>
      {parsed.blocks.map((block, idx) => renderBlockNode(block, `b${idx}`))}
    </div>
  );
}
