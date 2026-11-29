import { useEffect, useRef } from 'react';
import type { ChatMessage, Controller, TurnMetrics, UiState } from '../controller';

export function ChatView({ ctl, state }: { ctl: Controller; state: UiState }) {
  const endRef = useRef<HTMLDivElement>(null);
  const last = state.messages.at(-1);
  useEffect(() => {
    endRef.current?.scrollIntoView({ block: 'end' });
  }, [state.messages.length, last?.content]);

  return (
    <div className="messages">
      {state.messages.length === 0 && (
        <div className="empty">
          <p>Start a conversation.</p>
          <p className="hint">
            Hold the mic button (or the <kbd>Space</kbd> key) to talk, or switch to <b>Automatic</b> for hands-free conversation.
          </p>
        </div>
      )}
      {state.messages.map((m) => (
        <Message key={m.id} m={m} ctl={ctl} playing={state.speaking && state.speakingMsgId === m.id} dialectLabel={ctl.settings.dialect.profiles.find((p) => p.id === m.dialectId)?.label} />
      ))}
      <div ref={endRef} />
    </div>
  );
}

function Message({ m, ctl, playing, dialectLabel }: { m: ChatMessage; ctl: Controller; playing: boolean; dialectLabel?: string }) {
  const isUser = m.role === 'user';
  // For an interrupted reply, show what was spoken normally and the unspoken rest dimmed.
  const showSplit = m.interrupted && m.spoken !== undefined && m.content.startsWith(m.spoken.slice(0, 8));
  return (
    <div className={`msg ${m.role} ${m.error ? 'err' : ''}`}>
      <div className="bubble">
        {m.pending && !m.content ? (
          <span className="dots" aria-label="Thinking">
            <i />
            <i />
            <i />
          </span>
        ) : showSplit ? (
          <>
            {m.spoken}
            <span className="unspoken">{m.content.slice(m.spoken!.length)}</span>
          </>
        ) : (
          m.content
        )}
        {m.error && <div className="msg-error">⚠ {m.error}</div>}
      </div>
      <div className="meta">
        {isUser && m.viaVoice && <span title="Sent by voice">🎙</span>}
        {isUser && m.asrLanguage && (
          <span className="tag" title="Language detected by ASR">
            {m.asrLanguage}
          </span>
        )}
        {!isUser && dialectLabel && (
          <span className="tag dialect" title="Language of the reply (selects the TTS voice)">
            {dialectLabel}
          </span>
        )}
        {m.interrupted && <span className="tag">interrupted</span>}
        {m.metrics && <Metrics m={m.metrics} />}
        {!isUser && m.content && (
          <button className="icon" onClick={() => ctl.speakMessage(m.id)} title={playing ? 'Stop' : 'Play'}>
            {playing ? '■' : '▶'}
          </button>
        )}
        {isUser && (
          <button className="icon" onClick={() => ctl.deleteFrom(m.id)} title="Delete from here">
            ✕
          </button>
        )}
      </div>
    </div>
  );
}

function Metrics({ m }: { m: TurnMetrics }) {
  const parts: string[] = [];
  if (m.asrMs !== undefined) parts.push(`ASR ${m.asrMs}ms${m.speechSec ? ` (${m.speechSec}s audio)` : ''}`);
  if (m.llmFirstTokenMs !== undefined) parts.push(`LLM 1st token ${m.llmFirstTokenMs}ms`);
  if (m.firstAudioMs !== undefined) parts.push(`1st audio ${m.firstAudioMs}ms`);
  if (!parts.length) return null;
  return (
    <span className="metrics" title="Latency: ASR = transcription time; LLM/1st audio measured from sending the message">
      {parts.join(' · ')}
    </span>
  );
}
