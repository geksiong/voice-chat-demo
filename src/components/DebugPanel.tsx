import { useSyncExternalStore } from 'react';
import { requestLog, type RequestLogEntry } from '../api/http';

export function DebugPanel({ onClose }: { onClose: () => void }) {
  const entries = useSyncExternalStore(requestLog.subscribe, requestLog.get);
  return (
    <aside className="debug">
      <div className="debug-head">
        <b>API request log</b>
        <div className="spacer" />
        <button className="ghost" onClick={() => requestLog.clear()}>
          Clear
        </button>
        <button className="ghost" onClick={onClose} aria-label="Close">
          ✕
        </button>
      </div>
      <div className="debug-list">
        {entries.length === 0 && <p className="hint">No requests yet.</p>}
        {entries.map((e) => (
          <Entry key={e.id} e={e} />
        ))}
      </div>
    </aside>
  );
}

function Entry({ e }: { e: RequestLogEntry }) {
  return (
    <details className={`entry ${e.error ? 'error' : ''}`}>
      <summary>
        <span className={`kind ${e.kind}`}>{e.kind}</span>
        <span className="status">{e.status ?? (e.detail === 'aborted' ? 'aborted' : e.ms !== undefined ? 'ERR' : '…')}</span>
        <span className="ms">{e.ms !== undefined ? `${e.ms}ms` : ''}</span>
        <span className="url">
          {e.method} {e.url}
        </span>
      </summary>
      {e.request && (
        <>
          <div className="label">Request</div>
          <pre>{e.request}</pre>
        </>
      )}
      {e.detail && (
        <>
          <div className="label">Response</div>
          <pre>{e.detail}</pre>
        </>
      )}
    </details>
  );
}
