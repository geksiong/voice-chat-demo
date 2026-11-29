import { useEffect, useRef } from 'react';
import type { Controller, UiState } from '../controller';
import type { Settings } from '../settings';

function phaseLabel(s: UiState, mode: 'ptt' | 'vad'): { text: string; cls: string } {
  if (s.recording) return { text: 'Recording… release to stop', cls: 'rec' };
  if (s.userSpeaking) return { text: 'Hearing you…', cls: 'rec' };
  if (s.transcribing) return { text: 'Transcribing…', cls: 'busy' };
  if (s.generating && !s.speaking) return { text: 'Thinking…', cls: 'busy' };
  if (s.speaking) return { text: mode === 'vad' ? 'Speaking — talk to interrupt' : 'Speaking', cls: 'speak' };
  if (s.vadLoading) return { text: 'Loading voice detection…', cls: 'busy' };
  if (mode === 'vad') return s.vadActive ? { text: 'Listening', cls: 'listen' } : { text: 'Microphone off', cls: '' };
  return { text: 'Hold the mic button or Space to talk', cls: '' };
}

export function Composer({ ctl, state, settings }: { ctl: Controller; state: UiState; settings: Settings }) {
  const mode = settings.conversation.inputMode;
  const taRef = useRef<HTMLTextAreaElement>(null);
  const phase = phaseLabel(state, mode);
  const busy = state.generating || state.speaking;
  const review = mode === 'ptt' ? settings.conversation.reviewPtt : settings.conversation.reviewVad;

  // Hold Space to talk (when not typing in a field).
  useEffect(() => {
    if (mode !== 'ptt') return;
    const typing = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement;
      return t.tagName === 'TEXTAREA' || t.tagName === 'INPUT' || t.tagName === 'SELECT' || t.isContentEditable;
    };
    const down = (e: KeyboardEvent) => {
      if (e.code !== 'Space' || e.repeat || typing(e) || document.querySelector('.modal')) return;
      e.preventDefault();
      void ctl.pttDown();
    };
    const up = (e: KeyboardEvent) => {
      if (e.code !== 'Space' || typing(e)) return;
      e.preventDefault();
      void ctl.pttUp();
    };
    const blur = () => void ctl.pttUp();
    window.addEventListener('keydown', down);
    window.addEventListener('keyup', up);
    window.addEventListener('blur', blur);
    return () => {
      window.removeEventListener('keydown', down);
      window.removeEventListener('keyup', up);
      window.removeEventListener('blur', blur);
    };
  }, [ctl, mode]);

  // Focus the textarea when a transcript lands for review.
  const prevDraft = useRef(state.draft);
  useEffect(() => {
    if (state.draft && state.draft !== prevDraft.current && !state.recording) {
      const ta = taRef.current;
      if (ta) {
        ta.focus();
        ta.setSelectionRange(ta.value.length, ta.value.length);
      }
    }
    prevDraft.current = state.draft;
  }, [state.draft, state.recording]);

  const level = Math.min(1, state.micLevel * 8);

  return (
    <div className="composer">
      <div className={`status ${phase.cls}`}>
        <span className="dot" />
        {phase.text}
        {busy && (
          <button className="stop" onClick={() => ctl.interrupt()} title="Stop the assistant">
            ■ Stop
          </button>
        )}
      </div>
      {state.partialTranscript && (state.recording || state.userSpeaking || state.transcribing) && (
        <div className="partial" aria-live="polite">
          {state.partialTranscript}
        </div>
      )}
      <div className="row">
        {mode === 'ptt' ? (
          <button
            className={`mic ${state.recording ? 'recording' : ''}`}
            style={{ ['--level' as string]: state.recording ? level : 0 }}
            onPointerDown={(e) => {
              e.currentTarget.setPointerCapture(e.pointerId);
              void ctl.pttDown();
            }}
            onPointerUp={() => void ctl.pttUp()}
            onPointerCancel={() => ctl.pttCancel()}
            onContextMenu={(e) => e.preventDefault()}
            aria-label="Hold to talk"
            title="Hold to talk"
          >
            🎙
          </button>
        ) : (
          <button
            className={`mic ${state.vadActive ? 'listening' : ''} ${state.userSpeaking ? 'recording' : ''}`}
            style={{ ['--level' as string]: state.vadActive ? level : 0 }}
            onClick={() => void ctl.toggleVad()}
            disabled={state.vadLoading}
            aria-label={state.vadActive ? 'Stop listening' : 'Start listening'}
            title={state.vadActive ? 'Stop listening' : 'Start listening'}
          >
            {state.vadActive ? '🎙' : '🔇'}
          </button>
        )}
        <textarea
          ref={taRef}
          value={state.draft}
          onChange={(e) => ctl.setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault();
              ctl.sendDraft();
            } else if (e.key === 'Escape') {
              ctl.setDraft('');
            }
          }}
          placeholder={review ? 'Type a message, or speak — the transcript appears here for review. Enter to send.' : 'Type a message. Enter to send.'}
          rows={2}
        />
        <button className="send" onClick={() => ctl.sendDraft()} disabled={!state.draft.trim()}>
          Send
        </button>
      </div>
    </div>
  );
}
