import { useState, useMemo } from 'react';
import ReactMarkdown from 'react-markdown';
import rehypeHighlight from 'rehype-highlight';
import rehypeKatex from 'rehype-katex';
import remarkGfm from 'remark-gfm';
import remarkMath from 'remark-math';
import 'katex/dist/katex.min.css';
import { Copy, Check } from 'lucide-react';
import { AudioPlayer } from './AudioPlayer';
import { Scene3DButton } from './Scene3DViewer';
import { ToolCallCard } from './ToolCallCard';
import { ResearchTimeline } from './ResearchTimeline';
import { rehypeCitations } from '../../lib/rehype-citations';
import { rehypeAttention } from '../../lib/rehype-attention';
import { XRayFooter } from './XRayFooter';
import { SpeakMessageButton } from './SpeakMessageButton';
import { TranslateMessageButton } from './TranslateMessageButton';
import type { ChatMessage } from '../../types';
import { splitReasoning, stripThinkTags } from '../../lib/message-text';
import { ReasoningBox } from './ReasoningBox';
import { useAppStore } from '../../lib/store';
import { HudFrame, HudWaveform } from '../HudChrome';

interface Props {
  message: ChatMessage;
  isLive?: boolean;
}

function getTextContent(node: any): string {
  if (typeof node === 'string' || typeof node === 'number') {
    return String(node);
  }
  if (Array.isArray(node)) {
    return node.map(getTextContent).join('');
  }
  if (node?.props?.children) {
    return getTextContent(node.props.children);
  }
  return '';
}

function CodeBlockPre({ children, ...props }: any) {
  const [copied, setCopied] = useState(false);
  const codeElement = Array.isArray(children) ? children[0] : children;
  const className = codeElement?.props?.className || '';
  const match = /language-([\w-]+)/.exec(className);
  const lang = match ? match[1] : '';
  const code = getTextContent(codeElement?.props?.children).replace(/\n$/, '');

  if (lang === 'scene3d') return <Scene3DButton source={code} />;

  const handleCopy = () => {
    navigator.clipboard.writeText(code);
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };

  return (
    <div
      className="code-block-wrapper relative my-3"
      style={{ borderRadius: 'var(--radius-md)', overflow: 'hidden' }}
    >
      <div
        className="flex items-center justify-between px-4 py-1.5 text-xs"
        style={{ background: 'var(--color-bg-tertiary)', color: 'var(--color-text-tertiary)' }}
      >
        <span className="font-mono">{lang || 'code'}</span>
        <button
          onClick={handleCopy}
          className="flex items-center gap-1 px-2 py-0.5 rounded transition-colors cursor-pointer"
          style={{ color: 'var(--color-text-tertiary)' }}
          onMouseEnter={(e) => (e.currentTarget.style.color = 'var(--color-text-secondary)')}
          onMouseLeave={(e) => (e.currentTarget.style.color = 'var(--color-text-tertiary)')}
        >
          {copied ? <Check size={12} /> : <Copy size={12} />}
          {copied ? 'Copied' : 'Copy'}
        </button>
      </div>
      <pre {...props} style={{ margin: 0, borderRadius: 0 }}>
        {children}
      </pre>
    </div>
  );
}

export function CopyMessageButton({ content }: { content: string }) {
  const [copied, setCopied] = useState(false);

  const handleCopy = () => {
    navigator.clipboard.writeText(content);
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };

  return (
    <button
      onClick={handleCopy}
      className="p-1 rounded transition-opacity cursor-pointer"
      style={{ color: 'var(--color-text-tertiary)' }}
      title="Copy message"
    >
      {copied ? <Check size={14} /> : <Copy size={14} />}
    </button>
  );
}

export function MessageBubble({ message, isLive = false }: Props) {
  const isUser = message.role === 'user';

  const showReasoning = useAppStore((st) => st.settings.showReasoning ?? false);
  const split = useMemo(() => splitReasoning(message.content), [message.content]);
  const cleanContent = split.answer;
  const reasoningText = showReasoning ? split.reasoning : '';
  const engine = message.telemetry?.engine?.toLowerCase() || '';
  const isCloud = engine.includes('cloud') || engine.includes('azure') || engine.includes('copilot') || engine.includes('claude') || engine.includes('openai');
  const isLocal = engine.includes('ollama') || engine.includes('local') || engine.includes('guardian') || engine.includes('jarvis') || engine.includes('openjarvis');
  const agentColor = isCloud
    ? '#c55a11'
    : isLocal
      ? '#84cc16'
      : 'var(--color-text-tertiary)';
  const agentLabel = isCloud
    ? 'Cloud agent'
    : isLocal
      ? 'Guardian agent'
      : 'Agent';

  // Build a ref→source lookup once per render. Memoized so the rehype plugin
  // identity stays stable until the source list actually changes.
  const sourcesMap = useMemo(() => {
    const m = new Map<number, NonNullable<ChatMessage['researchSources']>[number]>();
    for (const s of message.researchSources ?? []) {
      if (typeof s.ref === 'number') m.set(s.ref, s);
    }
    return m;
  }, [message.researchSources]);

  const rehypePlugins = useMemo(() => {
    const base: any[] = [[rehypeHighlight, { detect: true }], rehypeKatex, rehypeAttention];
    if (sourcesMap.size > 0) base.push([rehypeCitations, { sources: sourcesMap }]);
    return base;
  }, [sourcesMap]);

  if (isUser) {
    return (
      <div className="group flex justify-end mb-4" data-message-id={message.id}>
        <div className="flex flex-col items-end gap-1.5 max-w-[85%]">
          <span
            style={{
              fontFamily: 'var(--font-hud)',
              fontSize: 9,
              letterSpacing: '0.22em',
              color: 'color-mix(in srgb, var(--color-accent-amber) 70%, transparent)',
            }}
          >
            YOU
          </span>
          <HudFrame
            accent="var(--color-accent-amber)"
            className="px-3.5 py-2.5"
            style={{
              background: 'color-mix(in srgb, var(--color-accent-amber) 8%, transparent)',
              borderLeft: '1.5px solid color-mix(in srgb, var(--color-accent-amber) 65%, transparent)',
            }}
          >
            <div
              style={{
                whiteSpace: 'pre-wrap',
                wordBreak: 'break-word',
                fontFamily: 'var(--font-hud)',
                fontSize: 13.5,
                lineHeight: 1.6,
                color: 'var(--color-text)',
              }}
            >
              {message.images && message.images.length > 0 && (
                <div className="flex flex-wrap gap-2 mb-2">
                  {message.images.map((img, i) => (
                    <img
                      key={i}
                      src={img.startsWith('data:') ? img : `data:image/jpeg;base64,${img}`}
                      alt=""
                      className="max-w-[240px] max-h-[240px] rounded-md object-contain"
                      style={{ border: '1px solid var(--color-border)' }}
                    />
                  ))}
                </div>
              )}
              {message.content}
            </div>
          </HudFrame>
          <div className="flex flex-wrap items-center gap-2 mt-1.5 max-w-full">
            <CopyMessageButton content={message.content} />
            <TranslateMessageButton content={message.content} />
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="group mb-6" data-message-id={message.id}>
      {/* Deep Research timeline (steps + status) */}
      {(message.isResearch || (message.researchTraces && message.researchTraces.length > 0)) && (
        <ResearchTimeline
          traces={message.researchTraces ?? []}
          isLive={isLive}
          hasContent={cleanContent.length > 0}
        />
      )}

      {/* Tool calls */}
      {message.toolCalls && message.toolCalls.length > 0 && (
        <div className="mb-3 flex flex-col gap-2">
          {message.toolCalls.map((tc) => (
            <ToolCallCard key={tc.id} toolCall={tc} />
          ))}
        </div>
      )}

      {/* Audio player (e.g. morning digest) */}
      {message.audio?.url && <AudioPlayer src={message.audio.url} />}

      {/* Assistant message */}
      {reasoningText && <ReasoningBox text={reasoningText} live={isLive && split.thinking} />}

      {/* While the model thinks there is no answer yet: no empty bubble, so nothing jumps. */}
      {(cleanContent || (isLive && !split.thinking)) && (
        <>
          <div
            className="mb-1.5 flex items-center gap-2"
            style={{
              fontFamily: 'var(--font-hud)',
              fontSize: 9,
              letterSpacing: '0.22em',
              color: 'color-mix(in srgb, var(--color-accent) 65%, transparent)',
            }}
          >
            J.A.R.V.I.S.
            <span className="font-mono text-[8px] px-1.5 py-0.5 rounded border" style={{ color: agentColor, borderColor: agentColor }}>
              {agentLabel}{message.telemetry?.model_id ? ` · ${message.telemetry.model_id}` : ''}
            </span>
          </div>
          <HudFrame
            className={`px-3.5 py-2.5 ${isLive ? 'hud-live-ring' : ''}`}
            style={{
              background: 'color-mix(in srgb, var(--color-accent) 4%, transparent)',
              borderLeft: '1.5px solid color-mix(in srgb, var(--color-accent) 55%, transparent)',
            }}
          >
            {cleanContent && (
              <div className="prose max-w-none">
                <ReactMarkdown
                  remarkPlugins={[remarkGfm, remarkMath]}
                  rehypePlugins={rehypePlugins}
                  components={{
                    pre: CodeBlockPre,
                  }}
                >
                  {cleanContent}
                </ReactMarkdown>
              </div>
            )}
            {isLive && (
              <div className="mt-1">
                <HudWaveform active bars={3} height={12} />
              </div>
            )}
          </HudFrame>
        </>
      )}

      {/* Footer: copy + translate + read aloud + x-ray */}
      <div className="flex flex-wrap items-center gap-2 mt-1.5">
        <CopyMessageButton content={cleanContent} />
        {!isLive && <TranslateMessageButton content={cleanContent} />}
        {!isLive && (
          <SpeakMessageButton messageId={message.id} content={cleanContent} />
        )}
      </div>
      <XRayFooter
        usage={message.usage}
        telemetry={message.telemetry}
        isResearch={message.isResearch}
      />
    </div>
  );
}
