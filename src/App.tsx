import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { FitAddon } from '@xterm/addon-fit';
import { Terminal } from '@xterm/xterm';

type SerialDevice = {
  path: string;
  manufacturer?: string;
  serialNumber?: string;
  vendorId?: string;
  productId?: string;
};

type PortSession = { path: string; baudRate: number; name?: string };
type LogRecord = { timestamp: string; direction: 'rx' | 'tx'; data: string };
type TerminalOutput = { text: string; start: number; end: number };
type SessionLoader = (portPath: string, rate: number, socket: WebSocket, reloadHistory?: boolean) => Promise<void>;
type InputMode = 'line' | 'character';
type ServerMessage =
  | { type: 'sessions'; sessions: PortSession[] }
  | { type: 'data'; port: string; data: string }
  | { type: 'log'; port: string; record: LogRecord }
  | { type: 'status'; port: string; status: string }
  | { type: 'port-closed'; port: string; intentional: boolean }
  | { type: 'error'; message: string };

const BAUD_RATES = [9600, 19200, 38400, 57600, 115200, 230400, 460800, 921600];
const HISTORY_LIMIT = 10_000;
const MAX_OUTPUT_CHARS = 10_000_000;
const TERMINAL_SCROLLBACK = 20_000;
const EMPTY_OUTPUT: TerminalOutput = { text: '', start: 0, end: 0 };

async function fetchJson<T>(url: string): Promise<T> {
  const response = await fetch(url);
  if (!response.ok) {
    const body = (await response.json().catch(() => ({}))) as { error?: string };
    throw new Error(body.error ?? `Request failed (${response.status}).`);
  }
  return response.json() as Promise<T>;
}

function formatHistoryTranscript(records: LogRecord[]): string {
  const received = records
    .filter((entry) => entry.direction === 'rx')
    .map((entry) => entry.data)
    .join('');
  return received
    .replace(/\r\n?/g, '\n')
    .replace(/\u001b\][\s\S]*?(?:\u0007|\u001b\\)/g, '')
    .replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, (sequence) => sequence.endsWith('m') ? sequence : '')
    .replace(/\u001b[@-_]/g, '')
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '');
}

function getSavedPortSelection(): string {
  try {
    return window.localStorage.getItem('serialdesk.selected-port') ?? '';
  } catch (error) {
    console.error('Unable to read the selected terminal from browser storage:', error);
    return '';
  }
}

function TerminalPane({
  port,
  mode,
  output,
  onSend,
}: {
  port: string;
  mode: InputMode;
  output: TerminalOutput;
  onSend: (port: string, data: string) => void;
}) {
  const hostRef = useRef<HTMLDivElement>(null);
  const terminalRef = useRef<Terminal | undefined>(undefined);
  const modeRef = useRef(mode);
  const sendRef = useRef(onSend);
  const inputRef = useRef('');
  const previousOutputEndRef = useRef(0);
  const [draft, setDraft] = useState('');
  const [scrollPosition, setScrollPosition] = useState(0);
  const [scrollMax, setScrollMax] = useState(0);

  modeRef.current = mode;
  sendRef.current = onSend;

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    previousOutputEndRef.current = 0;
    const terminal = new Terminal({
      cursorBlink: true,
      convertEol: true,
      scrollback: TERMINAL_SCROLLBACK,
      fontFamily: '"IBM Plex Mono", "SFMono-Regular", Consolas, monospace',
      fontSize: 13,
      theme: {
        background: '#111719',
        foreground: '#d8e1de',
        cursor: '#7de2ae',
        selectionBackground: '#315345',
        black: '#111719',
        green: '#7de2ae',
        brightGreen: '#a5f2c7',
        yellow: '#f1c97b',
        brightYellow: '#ffe2a0',
      },
    });
    const fit = new FitAddon();
    terminal.loadAddon(fit);
    terminal.open(host);
    terminalRef.current = terminal;
    fit.fit();

    const viewport = host.querySelector<HTMLElement>('.xterm-viewport');
    const updateScrollPosition = () => {
      if (!viewport) return;
      setScrollPosition(viewport.scrollTop);
      setScrollMax(viewport.scrollHeight - viewport.clientHeight);
    };
    terminal.onScroll(updateScrollPosition);
    terminal.onResize(updateScrollPosition);
    terminal.onWriteParsed(updateScrollPosition);
    viewport?.addEventListener('scroll', updateScrollPosition, { passive: true });
    updateScrollPosition();

    terminal.onData((data) => {
      if (modeRef.current === 'character') {
        sendRef.current(port, data);
        return;
      }
      if (data.includes('\x1b')) {
        sendRef.current(port, data);
        return;
      }
      for (const character of Array.from(data)) {
        if (character === '\r' || character === '\n') {
          sendRef.current(port, `${inputRef.current}\r`);
          inputRef.current = '';
          setDraft('');
        } else if (character === '\x7f' || character === '\b') {
          inputRef.current = Array.from(inputRef.current).slice(0, -1).join('');
          setDraft(inputRef.current);
        } else if (character === '\t') {
          inputRef.current += '\t';
          setDraft(inputRef.current);
        } else if (character === '\x1b' || (character < ' ' && character !== '')) {
          sendRef.current(port, character);
        } else {
          inputRef.current += character;
          setDraft(inputRef.current);
        }
      }
    });

    const observer = new ResizeObserver(() => fit.fit());
    observer.observe(host);
    return () => {
      observer.disconnect();
      viewport?.removeEventListener('scroll', updateScrollPosition);
      terminal.dispose();
      terminalRef.current = undefined;
      inputRef.current = '';
    };
  }, [port]);

  useEffect(() => {
    const terminal = terminalRef.current;
    const previousEnd = previousOutputEndRef.current;
    if (!terminal || output.end === previousEnd) return;
    if (output.start <= previousEnd && previousEnd <= output.end) {
      terminal.write(output.text.slice(previousEnd - output.start));
    } else {
      terminal.clear();
      terminal.write(output.text);
    }
    previousOutputEndRef.current = output.end;
  }, [output]);

  return (
    <div className="terminal-frame">
      <div className="terminal-view">
        <div className="terminal-host" ref={hostRef} />
        <input
          aria-label="Terminal scroll position"
          aria-orientation="vertical"
          className="terminal-scrollbar"
          type="range"
          min={0}
          max={scrollMax}
          value={Math.min(scrollPosition, scrollMax)}
          disabled={scrollMax === 0}
          onChange={(event) => {
            const viewport = hostRef.current?.querySelector<HTMLElement>('.xterm-viewport');
            if (viewport) viewport.scrollTop = Number(event.currentTarget.value);
          }}
        />
      </div>
      {mode === 'line' && (
        <div className="draft-line">
          <span className="draft-label">BUFFERED INPUT</span>
          <span className={draft ? 'draft-value' : 'draft-placeholder'}>
            {draft || 'Type a command, then press Enter'}
          </span>
          <span className="draft-enter">ENTER TO SEND</span>
        </div>
      )}
    </div>
  );
}

export default function App() {
  const socketRef = useRef<WebSocket | null>(null);
  const sessionLoaderRef = useRef<SessionLoader | null>(null);
  const loadedHistoryPortsRef = useRef(new Set<string>());
  const [socketConnected, setSocketConnected] = useState(false);
  const [devices, setDevices] = useState<SerialDevice[]>([]);
  const [sessions, setSessions] = useState<PortSession[]>([]);
  const [activatedPorts, setActivatedPorts] = useState<Set<string>>(() => new Set());
  const [selectedPort, setSelectedPort] = useState(getSavedPortSelection);
  const [baudRate, setBaudRate] = useState(115200);
  const [modes, setModes] = useState<Record<string, InputMode>>({});
  const [outputs, setOutputs] = useState<Record<string, TerminalOutput>>({});
  const [logs, setLogs] = useState<Record<string, LogRecord[]>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [renamingPort, setRenamingPort] = useState('');
  const [nameDraft, setNameDraft] = useState('');
  const selectedPortRef = useRef(selectedPort);
  selectedPortRef.current = selectedPort;

  useEffect(() => {
    try {
      if (selectedPort) window.localStorage.setItem('serialdesk.selected-port', selectedPort);
      else window.localStorage.removeItem('serialdesk.selected-port');
    } catch (storageError) {
      console.error('Unable to save the selected terminal in browser storage:', storageError);
      setError('Unable to save the selected terminal in this browser.');
    }
  }, [selectedPort]);

  const refreshPorts = useCallback(async () => {
    try {
      const result = await fetchJson<{ ports: SerialDevice[] }>('/api/ports');
      setDevices(result.ports);
      setSelectedPort((current) => current || result.ports[0]?.path || '');
    } catch (requestError) {
      setError(requestError instanceof Error ? requestError.message : 'Unable to load serial ports.');
    }
  }, []);

  useEffect(() => {
    void refreshPorts();
    void fetchJson<{ sessions: PortSession[] }>('/api/sessions')
      .then(({ sessions: currentSessions }) => {
        setSessions(currentSessions);
        setSelectedPort((current) => (
          currentSessions.some((session) => session.path === current)
            ? current
            : currentSessions[0]?.path || current
        ));
      })
      .catch((requestError: unknown) => {
        setError(requestError instanceof Error ? requestError.message : 'Unable to load active sessions.');
      });

    let retryTimer: ReturnType<typeof setTimeout>;
    let disposed = false;
    const connect = () => {
      let receivedInitialSnapshot = false;
      const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      const socket = new WebSocket(`${protocol}//${window.location.host}/ws`);
      socketRef.current = socket;
      socket.onopen = () => setSocketConnected(true);
      socket.onmessage = (event: MessageEvent<string>) => {
        let message: ServerMessage;
        try {
          message = JSON.parse(event.data) as ServerMessage;
        } catch {
          setError('Received an unreadable message from the serial server.');
          return;
        }
        if (message.type === 'sessions') {
          setSessions(message.sessions);
          if (!receivedInitialSnapshot) {
            receivedInitialSnapshot = true;
            const session = message.sessions.find(({ path }) => path === selectedPortRef.current)
              ?? message.sessions[0];
            const loadSession = sessionLoaderRef.current;
            if (session && loadSession) {
              void loadSession(session.path, session.baudRate, socket, true).catch((requestError: unknown) => {
                if (!disposed) {
                  setError(requestError instanceof Error ? requestError.message : 'Unable to restore terminal history.');
                }
              });
            }
          }
        } else if (message.type === 'data') {
          setOutputs((current) => {
            const previous = current[message.port] ?? EMPTY_OUTPUT;
            const combined = previous.text + message.data;
            const discarded = Math.max(0, combined.length - MAX_OUTPUT_CHARS);
            return {
              ...current,
              [message.port]: {
                text: discarded ? combined.slice(discarded) : combined,
                start: previous.start + discarded,
                end: previous.end + message.data.length,
              },
            };
          });
          setLogs((current) => ({
            ...current,
            [message.port]: [
              ...(current[message.port] ?? []),
              { timestamp: new Date().toISOString(), direction: 'rx' as const, data: message.data },
            ].slice(-500),
          }));
        } else if (message.type === 'log') {
          setLogs((current) => ({
            ...current,
            [message.port]: [...(current[message.port] ?? []), message.record].slice(-500),
          }));
        } else if (message.type === 'error') {
          setError(message.message);
        } else if (message.type === 'port-closed') {
          loadedHistoryPortsRef.current.delete(message.port);
          setActivatedPorts((current) => {
            const next = new Set(current);
            next.delete(message.port);
            return next;
          });
          if (!message.intentional) setError(`${message.port} was disconnected.`);
        }
      };
      socket.onclose = () => {
        setSocketConnected(false);
        if (!disposed) retryTimer = setTimeout(connect, 1500);
      };
      socket.onerror = () => socket.close();
    };
    connect();
    return () => {
      disposed = true;
      clearTimeout(retryTimer);
      socketRef.current?.close();
    };
  }, [refreshPorts]);

  const loadSessionHistory: SessionLoader = async (portPath, rate, socket, reloadHistory = false) => {
    if (socket.readyState !== WebSocket.OPEN) {
      throw new Error('The serial server is disconnected. Reconnect before opening this terminal.');
    }
    if (reloadHistory || !loadedHistoryPortsRef.current.has(portPath)) {
      const { records } = await fetchJson<{ records: LogRecord[] }>(
        `/api/logs?port=${encodeURIComponent(portPath)}&limit=${HISTORY_LIMIT}`,
      );
      setLogs((current) => ({ ...current, [portPath]: records.slice(-500) }));
      const restoredOutput = formatHistoryTranscript(records);
      const discarded = Math.max(0, restoredOutput.length - MAX_OUTPUT_CHARS);
      setOutputs((current) => ({
        ...current,
        [portPath]: {
          text: discarded ? restoredOutput.slice(discarded) : restoredOutput,
          start: discarded,
          end: restoredOutput.length,
        },
      }));
      loadedHistoryPortsRef.current.add(portPath);
    }
    if (socket.readyState !== WebSocket.OPEN) {
      throw new Error('The serial server disconnected before history could be restored.');
    }
    socket.send(JSON.stringify({ type: 'open', port: portPath, baudRate: rate }));
    setActivatedPorts((current) => new Set(current).add(portPath));
    setModes((current) => ({ ...current, [portPath]: current[portPath] ?? 'character' }));
    setSelectedPort(portPath);
  };
  sessionLoaderRef.current = loadSessionHistory;

  const send = useCallback((portPath: string, data: string) => {
    const socket = socketRef.current;
    if (socket?.readyState === WebSocket.OPEN) {
      socket.send(JSON.stringify({ type: 'write', port: portPath, data }));
    } else {
      setError('The serial server is disconnected. Reconnect before sending input.');
    }
  }, []);

  const openSession = useCallback(async (portPath: string, rate: number) => {
    const socket = socketRef.current;
    if (!socket || socket.readyState !== WebSocket.OPEN) {
      setError('The serial server is still connecting.');
      return;
    }
    setBusy(true);
    setError('');
    try {
      await loadSessionHistory(portPath, rate, socket);
    } catch (requestError) {
      setError(requestError instanceof Error ? requestError.message : 'Unable to open the serial session.');
    } finally {
      setBusy(false);
    }
  }, []);

  const activeSession = sessions.find((session) => session.path === selectedPort);
  const device = devices.find((candidate) => candidate.path === selectedPort);
  const activeMode = modes[selectedPort] ?? 'character';
  const activeLogs = logs[selectedPort] ?? [];

  const closeSession = (portPath: string) => {
    const socket = socketRef.current;
    if (socket?.readyState === WebSocket.OPEN) {
      socket.send(JSON.stringify({ type: 'close', port: portPath }));
    }
    setSelectedPort((current) => (current === portPath ? '' : current));
  };

  const closePort = () => {
    if (!window.confirm(`Close ${selectedPort} for all connected clients?`)) return;
    const socket = socketRef.current;
    if (socket?.readyState === WebSocket.OPEN) {
      socket.send(JSON.stringify({ type: 'close-port', port: selectedPort }));
    } else {
      setError('The serial server is disconnected. Reconnect before closing the port.');
    }
  };

  const startRenaming = () => {
    if (!activeSession) return;
    setNameDraft(activeSession.name ?? '');
    setRenamingPort(activeSession.path);
  };

  const renameTerminal = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const socket = socketRef.current;
    if (!socket || socket.readyState !== WebSocket.OPEN) {
      setError('The serial server is disconnected. Reconnect before renaming a terminal.');
      return;
    }
    socket.send(JSON.stringify({
      type: 'rename',
      port: renamingPort,
      name: nameDraft.trim(),
    }));
    setRenamingPort('');
  };

  return (
    <main className="app-shell">
      <header className="topbar">
        <a className="brand" href="#" aria-label="Serial Console home">
          <span className="brand-mark"><span /></span>
          <span>serial<span className="brand-light">desk</span></span>
        </a>
        <div className="topbar-right">
          <span className="server-state">
            <i className={socketConnected ? 'state-dot online' : 'state-dot'} />
            {socketConnected ? 'SERVER CONNECTED' : 'CONNECTING'}
          </span>
          <button className="icon-button" onClick={() => void refreshPorts()} title="Refresh ports" aria-label="Refresh serial ports">
            ↻
          </button>
        </div>
      </header>

      <section className="workspace">
        <aside className="sidebar">
          <div className="section-heading">
            <div>
              <span className="eyebrow">HARDWARE</span>
              <h1>Serial ports</h1>
            </div>
            <span className="count-badge">{devices.length.toString().padStart(2, '0')}</span>
          </div>

          <div className="port-picker">
            <label htmlFor="port-select">Available devices</label>
            <select id="port-select" value={selectedPort} onChange={(event) => setSelectedPort(event.target.value)}>
              {devices.length === 0 && <option value="">No serial devices found</option>}
              {devices.map((port) => <option key={port.path} value={port.path}>{port.path}</option>)}
            </select>
            <div className="port-metadata">
              <span>{device?.manufacturer || 'Serial device'}</span>
              {device?.vendorId && <span>VID {device.vendorId} · PID {device.productId}</span>}
            </div>
            <div className="connect-controls">
              <select aria-label="Baud rate" value={baudRate} onChange={(event) => setBaudRate(Number(event.target.value))}>
                {BAUD_RATES.map((rate) => <option key={rate} value={rate}>{rate.toLocaleString()} baud</option>)}
              </select>
              <button
                className="connect-button"
                disabled={!selectedPort || !socketConnected || busy}
                onClick={() => void openSession(selectedPort, baudRate)}
              >
                {activeSession ? 'Open terminal' : 'Connect'} <span>↗</span>
              </button>
            </div>
          </div>

          <div className="sidebar-divider" />
          <div className="section-heading active-heading">
            <div>
              <span className="eyebrow">WORKSPACE</span>
              <h2>Open terminals</h2>
            </div>
            <span className="count-badge">{sessions.length.toString().padStart(2, '0')}</span>
          </div>
          <nav className="session-list" aria-label="Open serial terminals">
            {sessions.map((session) => (
              <button
                className={`session-item ${session.path === selectedPort ? 'selected' : ''}`}
                key={session.path}
                onClick={() => void openSession(session.path, session.baudRate)}
              >
                <span className="session-icon">›_</span>
                <span className="session-copy">
                  <strong>{session.name || session.path}</strong>
                  <small>{session.name ? `${session.path} · ` : ''}{session.baudRate.toLocaleString()} baud</small>
                </span>
                <span className="session-live" title="Connected" />
              </button>
            ))}
            {sessions.length === 0 && (
              <div className="empty-sidebar">
                <span className="empty-symbol">⌁</span>
                <span>No active terminals</span>
                <small>Connect a serial device to get started.</small>
              </div>
            )}
          </nav>
          <div className="sidebar-footer">
            <span className="footer-led" />
            <span>LOCAL SERIAL HOST</span>
            <span className="footer-version">v1.0</span>
          </div>
        </aside>

        <section className="main-panel">
          {error && (
            <div className="error-banner" role="alert">
              <span>{error}</span>
              <button onClick={() => setError('')} aria-label="Dismiss error">×</button>
            </div>
          )}
          {activeSession ? (
            <>
              <div className="terminal-header">
                <div className="terminal-title">
                  <div className="breadcrumb"><span>TERMINALS</span><b>/</b><strong title={activeSession.name || activeSession.path}>{activeSession.name || activeSession.path}</strong></div>
                  <div className="terminal-subtitle">
                    <span className="connected-pill"><i /> CONNECTED</span>
                    <span className="meta-divider" />
                    <span>{activeSession.path}</span>
                    <span className="meta-divider" />
                    <span>{activeSession.baudRate.toLocaleString()} baud</span>
                    {device?.manufacturer && <><span className="meta-divider" /><span>{device.manufacturer}</span></>}
                  </div>
                </div>
                <div className="terminal-actions">
                  <button className="rename-button" onClick={startRenaming} title="Change this terminal's name">
                    Rename
                  </button>
                  <div className="mode-toggle" role="group" aria-label="Input mode">
                    <button className={activeMode === 'line' ? 'active' : ''} onClick={() => setModes((current) => ({ ...current, [selectedPort]: 'line' }))}>
                      Line
                    </button>
                    <button className={activeMode === 'character' ? 'active' : ''} onClick={() => setModes((current) => ({ ...current, [selectedPort]: 'character' }))}>
                      Character
                    </button>
                  </div>
                  <button className="disconnect-button" onClick={() => closeSession(selectedPort)} title="Disconnect this browser from the terminal">
                    Close
                  </button>
                  <button className="close-port-button" onClick={closePort} title="Close this serial port for all clients">
                    Close port
                  </button>
                </div>
              </div>

              <div className="terminal-tabs" role="tablist" aria-label="Serial terminal tabs">
                {sessions.map((session) => (
                  <button
                    key={session.path}
                    className={`terminal-tab ${session.path === selectedPort ? 'active' : ''}`}
                    role="tab"
                    aria-selected={session.path === selectedPort}
                    onClick={() => void openSession(session.path, session.baudRate)}
                  >
                    <i />
                    <span className="terminal-tab-label" title={session.path}>{session.name || session.path}</span>
                    <span>{session.baudRate.toLocaleString()}</span>
                    <span
                      className="tab-close"
                      role="button"
                      aria-label={`Close ${session.path}`}
                      onClick={(event) => { event.stopPropagation(); closeSession(session.path); }}
                    >×</span>
                  </button>
                ))}
                <div className="tabs-spacer" />
                <div className="session-count">{sessions.length} {sessions.length === 1 ? 'SESSION' : 'SESSIONS'}</div>
              </div>

              <div className="terminal-content">
                <div className="terminal-meta">
                  <span><i className="rx-dot" /> LIVE OUTPUT</span>
                  <span>UTF-8 <b>·</b> 20K SCROLLBACK</span>
                </div>
                <div className="terminal-pane-stack">
                  {sessions.filter((session) => activatedPorts.has(session.path)).map((session) => (
                    <div
                      className={`terminal-pane-slot ${session.path === selectedPort ? 'active' : ''}`}
                      key={session.path}
                    >
                      <TerminalPane
                        port={session.path}
                        mode={modes[session.path] ?? 'character'}
                        output={outputs[session.path] ?? EMPTY_OUTPUT}
                        onSend={send}
                      />
                    </div>
                  ))}
                </div>
                <div className="terminal-footer">
                  <span>INPUT MODE <strong>{activeMode === 'line' ? 'LINE BUFFERED' : 'CHARACTER STREAM'}</strong></span>
                  <span>
                    {activeMode === 'line'
                      ? 'BACKSPACE TO EDIT · TAB INSERTS · ENTER TO SEND'
                      : 'KEYS SENT IMMEDIATELY · BACKSPACE AND TAB PASSED THROUGH'}
                  </span>
                </div>
              </div>

              <details className="log-panel">
                <summary>
                  <span>SESSION LOG</span>
                  <span className="log-summary-meta">{activeLogs.length} recent events <b>·</b> saved on host</span>
                  <span className="summary-chevron">⌄</span>
                </summary>
                <div className="log-list">
                  {activeLogs.length === 0 ? (
                    <p className="log-empty">No activity recorded yet. Serial input and output are saved automatically.</p>
                  ) : activeLogs.slice().reverse().map((entry, index) => (
                    <div className="log-row" key={`${entry.timestamp}-${index}`}>
                      <time>{new Date(entry.timestamp).toLocaleTimeString()}</time>
                      <b className={entry.direction}>{entry.direction.toUpperCase()}</b>
                      <code>{entry.data.replace(/\r/g, '\\r').replace(/\n/g, '\\n')}</code>
                    </div>
                  ))}
                </div>
              </details>
            </>
          ) : (
            <div className="welcome-screen">
              <div className="welcome-content">
                <div className="welcome-art">
                  <div className="art-ring ring-one" />
                  <div className="art-ring ring-two" />
                  <div className="art-core"><span>&gt;_</span><i /></div>
                  <div className="art-node node-one" />
                  <div className="art-node node-two" />
                  <div className="art-node node-three" />
                </div>
                <span className="eyebrow">SERIAL WORKSPACE</span>
                <h2>Your hardware,<br /><em>in the terminal.</em></h2>
                <p>Connect a serial device to start a live session. Output is shared with connected browser clients and logged locally on this host.</p>
                <div className="welcome-steps">
                  <div><span>01</span><b>Select a port and baud rate</b></div>
                  <div><span>02</span><b>Choose line or character input</b></div>
                  <div><span>03</span><b>Work together in real time</b></div>
                </div>
                {devices.length === 0 && (
                  <div className="no-devices-note">
                    <i /> No serial devices detected <button onClick={() => void refreshPorts()}>Refresh</button>
                  </div>
                )}
              </div>
              <div className="welcome-coordinates">SERIALDESK <span>·</span> 01</div>
            </div>
          )}
          {renamingPort && (
            <div className="rename-backdrop">
              <form
                className="rename-dialog"
                role="dialog"
                aria-modal="true"
                aria-labelledby="rename-title"
                onSubmit={renameTerminal}
                onKeyDown={(event) => {
                  if (event.key === 'Escape') setRenamingPort('');
                }}
              >
                <span className="eyebrow">TERMINAL SETTINGS</span>
                <h2 id="rename-title">Name this terminal</h2>
                <p>Give this port a recognizable name. The port path stays visible in the terminal details.</p>
                <label htmlFor="terminal-name">Terminal name</label>
                <input
                  id="terminal-name"
                  autoFocus
                  maxLength={40}
                  value={nameDraft}
                  onChange={(event) => setNameDraft(event.target.value)}
                  placeholder="e.g. Sensor board"
                />
                <small>Leave blank to use the port name. Up to 40 characters.</small>
                <div className="rename-actions">
                  <button type="button" className="rename-cancel" onClick={() => setRenamingPort('')}>Cancel</button>
                  <button type="submit" className="rename-save">Save name</button>
                </div>
              </form>
            </div>
          )}
        </section>
      </section>
    </main>
  );
}
