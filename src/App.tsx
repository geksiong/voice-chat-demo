import { useEffect, useState, useSyncExternalStore } from 'react';
import { Controller } from './controller';
import { loadSettings, type Settings } from './settings';
import { ChatView } from './components/ChatView';
import { Composer } from './components/Composer';
import { SettingsPanel } from './components/SettingsPanel';
import { DebugPanel } from './components/DebugPanel';
import { AUTO } from './dialect';

export default function App() {
  const [boot, setBoot] = useState<{ ctl: Controller; deployDefaults: Settings } | null>(null);

  useEffect(() => {
    let ctl: Controller | undefined;
    let cancelled = false;
    loadSettings().then(({ settings, deployDefaults }) => {
      if (cancelled) return;
      ctl = new Controller(settings);
      setBoot({ ctl, deployDefaults });
    });
    return () => {
      cancelled = true;
      ctl?.dispose();
    };
  }, []);

  if (!boot) return <div className="loading">Loading…</div>;
  return <Main ctl={boot.ctl} deployDefaults={boot.deployDefaults} />;
}

function Main({ ctl, deployDefaults }: { ctl: Controller; deployDefaults: Settings }) {
  const state = useSyncExternalStore(ctl.subscribe, ctl.getState);
  const [settings, setSettings] = useState(ctl.settings);
  const [showSettings, setShowSettings] = useState(false);
  const [showDebug, setShowDebug] = useState(false);

  const apply = async (next: Settings) => {
    setSettings(next);
    await ctl.updateSettings(next);
  };
  const conv = settings.conversation;

  return (
    <div className="app">
      <header className="topbar">
        <h1>Voice Chat</h1>
        <div className="seg" role="group" aria-label="Input mode">
          <button className={conv.inputMode === 'ptt' ? 'on' : ''} onClick={() => apply({ ...settings, conversation: { ...conv, inputMode: 'ptt' } })} title="Hold to talk, review transcript, then send">
            Push-to-talk
          </button>
          <button className={conv.inputMode === 'vad' ? 'on' : ''} onClick={() => apply({ ...settings, conversation: { ...conv, inputMode: 'vad' } })} title="Hands-free: voice activity detection decides when you start and stop">
            Automatic
          </button>
        </div>
        <label className="toggle" title="Language the AI replies in. Auto = match the language or dialect you speak.">
          <select
            className="dialect-select"
            value={settings.dialect.mode}
            onChange={(e) => apply({ ...settings, dialect: { ...settings.dialect, mode: e.target.value } })}
          >
            <option value={AUTO}>Auto · match my language</option>
            {settings.dialect.profiles.map((p) => (
              <option key={p.id} value={p.id}>
                {p.label}
              </option>
            ))}
          </select>
        </label>
        <label className="toggle" title="Speak replies automatically as they are generated">
          <input type="checkbox" checked={conv.autoTts} onChange={(e) => apply({ ...settings, conversation: { ...conv, autoTts: e.target.checked } })} />
          Auto-speak
        </label>
        <div className="spacer" />
        <button className="ghost" onClick={() => ctl.clearChat()} title="Clear conversation">
          Clear
        </button>
        <button className={`ghost ${showDebug ? 'active' : ''}`} onClick={() => setShowDebug((v) => !v)} title="Show API request log">
          Log
        </button>
        <button className="ghost" onClick={() => setShowSettings(true)} title="Endpoints & options">
          ⚙ Settings
        </button>
      </header>

      <div className="body">
        <main className="chat">
          <ChatView ctl={ctl} state={state} />
          {state.error && (
            <div className="error-bar" role="alert">
              <span>{state.error}</span>
              <button className="ghost" onClick={() => ctl.clearError()} aria-label="Dismiss">
                ✕
              </button>
            </div>
          )}
          <Composer ctl={ctl} state={state} settings={settings} />
        </main>
        {showDebug && <DebugPanel onClose={() => setShowDebug(false)} />}
      </div>

      {showSettings && <SettingsPanel ctl={ctl} settings={settings} deployDefaults={deployDefaults} onSave={apply} onClose={() => setShowSettings(false)} />}
    </div>
  );
}
