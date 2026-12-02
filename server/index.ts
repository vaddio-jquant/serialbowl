import { createHash } from 'node:crypto';
import { appendFile, mkdir, open as openFile, readFile, rename, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { basename, resolve } from 'node:path';
import express from 'express';
import { SerialPort } from 'serialport';
import { WebSocket, WebSocketServer } from 'ws';

const host = process.env.HOST ?? '127.0.0.1';
const port = Number(process.env.PORT ?? 3001);
const logDirectory = resolve(process.env.SERIAL_LOG_DIR ?? 'logs');
const portNamesPath = resolve(logDirectory, 'port-names.json');
const maxLogReadBytes = 20 * 1024 * 1024;
const app = express();
const httpServer = createServer(app);
const webSocketServer = new WebSocketServer({ noServer: true });

type Direction = 'rx' | 'tx';
type LogRecord = { timestamp: string; direction: Direction; data: string };
type ClientMessage =
  | { type: 'open'; port: string; baudRate: number }
  | { type: 'write'; port: string; data: string }
  | { type: 'close'; port: string }
  | { type: 'close-port'; port: string }
  | { type: 'rename'; port: string; name: string };

type PortSession = {
  path: string;
  baudRate: number;
  serial: SerialPort;
  clients: Set<WebSocket>;
  pendingLog: string[];
  flushTimer: NodeJS.Timeout;
  flushPromise?: Promise<void>;
  releasePromise?: Promise<void>;
};

const sessions = new Map<string, PortSession>();
const clientSessions = new Map<WebSocket, Set<string>>();
const portNames = new Map<string, string>();
let nameWriteQueue = Promise.resolve();

function send(socket: WebSocket, message: unknown): void {
  if (socket.readyState === WebSocket.OPEN) {
    socket.send(JSON.stringify(message));
  }
}

function broadcast(session: PortSession, message: unknown): void {
  for (const client of session.clients) send(client, message);
}

function sessionSnapshot(): Array<{ path: string; baudRate: number; name?: string }> {
  return [...sessions.values()].map(({ path, baudRate }) => ({
    path,
    baudRate,
    ...(portNames.has(path) ? { name: portNames.get(path) } : {}),
  }));
}

function broadcastSessions(): void {
  const message = { type: 'sessions', sessions: sessionSnapshot() };
  for (const client of webSocketServer.clients) send(client, message);
}

async function loadPortNames(): Promise<void> {
  let contents: string;
  try {
    contents = await readFile(portNamesPath, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }

  const parsed: unknown = JSON.parse(contents);
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error(`Invalid terminal names file: ${portNamesPath}`);
  }
  for (const [path, name] of Object.entries(parsed)) {
    if (typeof name !== 'string' || name.trim().length > 40) {
      throw new Error(`Invalid terminal name for ${path} in ${portNamesPath}`);
    }
    if (name.trim()) portNames.set(path, name.trim());
  }
}

function savePortName(path: string, name: string): Promise<void> {
  const operation = nameWriteQueue.then(async () => {
    const updatedNames = new Map(portNames);
    if (name) updatedNames.set(path, name);
    else updatedNames.delete(path);

    const temporaryPath = `${portNamesPath}.${process.pid}.tmp`;
    await writeFile(temporaryPath, JSON.stringify(Object.fromEntries(updatedNames), null, 2), 'utf8');
    await rename(temporaryPath, portNamesPath);
    portNames.clear();
    for (const [savedPath, savedName] of updatedNames) portNames.set(savedPath, savedName);
  });
  nameWriteQueue = operation.then(() => undefined, () => undefined);
  return operation;
}

function logPath(portPath: string): string {
  const safeName = basename(portPath).replace(/[^a-zA-Z0-9._-]/g, '_').slice(-48) || 'serial';
  const digest = createHash('sha256').update(portPath).digest('hex').slice(0, 12);
  return resolve(logDirectory, `${safeName}-${digest}.jsonl`);
}

async function readRecentLogRecords(portPath: string, limit: number): Promise<LogRecord[]> {
  const file = await openFile(logPath(portPath), 'r');
  try {
    const { size } = await file.stat();
    const bytesToRead = Math.min(size, maxLogReadBytes);
    if (bytesToRead === 0) return [];

    const buffer = Buffer.alloc(bytesToRead);
    const { bytesRead } = await file.read(buffer, 0, bytesToRead, size - bytesToRead);
    let contents = buffer.subarray(0, bytesRead).toString('utf8');
    if (size > bytesToRead) {
      const firstNewline = contents.indexOf('\n');
      contents = firstNewline === -1 ? '' : contents.slice(firstNewline + 1);
    }

    return contents
      .split('\n')
      .filter(Boolean)
      .slice(-limit)
      .map((line) => JSON.parse(line) as LogRecord);
  } finally {
    await file.close();
  }
}

function record(session: PortSession, direction: Direction, data: string): LogRecord {
  const entry: LogRecord = { timestamp: new Date().toISOString(), direction, data };
  session.pendingLog.push(`${JSON.stringify(entry)}\n`);
  return entry;
}

async function flushLogs(session: PortSession): Promise<void> {
  if (session.flushPromise) return session.flushPromise;
  const batch = session.pendingLog.splice(0);
  if (batch.length === 0) return;

  session.flushPromise = appendFile(logPath(session.path), batch.join(''), 'utf8')
    .catch((error: unknown) => {
      session.pendingLog.unshift(...batch);
      console.error(`Unable to save serial log for ${session.path}:`, error);
    })
    .finally(() => {
      session.flushPromise = undefined;
    });
  return session.flushPromise;
}

function releaseSession(session: PortSession, intentional = false): Promise<void> {
  if (session.releasePromise) return session.releasePromise;
  session.releasePromise = Promise.resolve().then(async () => {
    clearInterval(session.flushTimer);
    if (session.serial.isOpen) {
      await new Promise<void>((resolveClose) => {
        session.serial.close(() => resolveClose());
      });
    }
    await flushLogs(session);
    sessions.delete(session.path);
    for (const client of session.clients) {
      const paths = clientSessions.get(client);
      paths?.delete(session.path);
      if (paths?.size === 0) clientSessions.delete(client);
      send(client, { type: 'port-closed', port: session.path, intentional });
    }
    session.clients.clear();
    broadcastSessions();
  });
  return session.releasePromise;
}

async function availablePortPaths(): Promise<Set<string>> {
  const ports = await SerialPort.list();
  return new Set(ports.map(({ path }) => path));
}

app.get('/api/ports', async (_request, response) => {
  try {
    response.json({ ports: await SerialPort.list() });
  } catch (error) {
    console.error('Unable to enumerate serial ports:', error);
    response.status(500).json({ error: 'Unable to enumerate serial ports.' });
  }
});

app.get('/api/sessions', (_request, response) => {
  response.json({ sessions: sessionSnapshot() });
});

app.get('/api/logs', async (request, response) => {
  const portPath = request.query.port;
  if (typeof portPath !== 'string' || portPath.length === 0) {
    response.status(400).json({ error: 'A port path is required.' });
    return;
  }

  try {
    if (!(await availablePortPaths()).has(portPath)) {
      response.status(404).json({ error: 'Serial port was not found.' });
      return;
    }

    const activeSession = sessions.get(portPath);
    if (activeSession) await flushLogs(activeSession);

    const requestedLimit = Number(request.query.limit ?? 10_000);
    const limit = Number.isFinite(requestedLimit)
      ? Math.min(10_000, Math.max(1, Math.floor(requestedLimit)))
      : 10_000;
    let records: LogRecord[];
    try {
      records = await readRecentLogRecords(portPath, limit);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        response.json({ records: [] });
        return;
      }
      throw error;
    }
    response.json({ records });
  } catch (error) {
    console.error(`Unable to read serial log for ${portPath}:`, error);
    response.status(500).json({ error: 'Unable to read serial log.' });
  }
});

httpServer.on('upgrade', (request, socket, head) => {
  if (request.url !== '/ws') {
    socket.destroy();
    return;
  }
  webSocketServer.handleUpgrade(request, socket, head, (webSocket) => {
    webSocketServer.emit('connection', webSocket, request);
  });
});

webSocketServer.on('connection', (socket) => {
  clientSessions.set(socket, new Set());
  send(socket, { type: 'sessions', sessions: sessionSnapshot() });

  socket.on('message', (rawMessage) => {
    void handleMessage(socket, rawMessage.toString()).catch((error: unknown) => {
      console.error('Unable to handle WebSocket message:', error);
      send(socket, { type: 'error', message: 'The serial request could not be completed.' });
    });
  });

  socket.on('close', () => {
    void detachClient(socket);
  });
});

async function openPort(socket: WebSocket, requestedPath: string, baudRate: number): Promise<void> {
  if (!Number.isInteger(baudRate) || baudRate < 50 || baudRate > 3_000_000) {
    send(socket, { type: 'error', message: 'Choose a baud rate between 50 and 3,000,000.' });
    return;
  }
  if (!(await availablePortPaths()).has(requestedPath)) {
    send(socket, { type: 'error', message: `Serial port ${requestedPath} was not found.` });
    return;
  }

  let session = sessions.get(requestedPath);
  if (session) {
    if (session.baudRate !== baudRate) {
      send(socket, {
        type: 'error',
        message: `${requestedPath} is already open at ${session.baudRate} baud.`,
      });
      return;
    }
  } else {
    const serial = new SerialPort({ path: requestedPath, baudRate, autoOpen: false });
    session = {
      path: requestedPath,
      baudRate,
      serial,
      clients: new Set(),
      pendingLog: [],
      flushTimer: setInterval(() => {
        void flushLogs(session!);
      }, 1000),
    };
    session.flushTimer.unref();
    sessions.set(requestedPath, session);

    serial.on('data', (buffer: Buffer) => {
      const data = buffer.toString('utf8');
      record(session!, 'rx', data);
      broadcast(session!, { type: 'data', port: requestedPath, data });
    });
    serial.on('error', (error: Error) => {
      console.error(`Serial error on ${requestedPath}:`, error);
      broadcast(session!, { type: 'error', message: `${requestedPath}: ${error.message}` });
    });
    serial.on('close', () => {
      void releaseSession(session!);
    });

    serial.open((error) => {
      if (error) {
        broadcast(session!, {
          type: 'error',
          message: `Could not open ${requestedPath}: ${error.message}`,
        });
        void releaseSession(session!);
        return;
      }
      broadcast(session!, { type: 'status', port: requestedPath, status: 'connected' });
    });
  }

  session.clients.add(socket);
  clientSessions.get(socket)?.add(requestedPath);
  send(socket, { type: 'status', port: requestedPath, status: 'connected' });
  broadcastSessions();
}

async function detachClient(socket: WebSocket, requestedPath?: string): Promise<void> {
  const paths = clientSessions.get(socket);
  if (!paths) return;
  const toDetach = requestedPath ? [requestedPath] : [...paths];
  for (const path of toDetach) {
    paths.delete(path);
    const session = sessions.get(path);
    if (!session) continue;
    session.clients.delete(socket);
  }
  if (paths.size === 0) clientSessions.delete(socket);
}

async function handleMessage(socket: WebSocket, rawMessage: string): Promise<void> {
  let message: ClientMessage;
  try {
    message = JSON.parse(rawMessage) as ClientMessage;
  } catch {
    send(socket, { type: 'error', message: 'Invalid WebSocket message.' });
    return;
  }
  if (!message || typeof message !== 'object' || typeof message.type !== 'string') {
    send(socket, { type: 'error', message: 'Invalid WebSocket message.' });
    return;
  }

  if (message.type === 'open' && typeof message.port === 'string' && typeof message.baudRate === 'number') {
    await openPort(socket, message.port, message.baudRate);
    return;
  }
  if (message.type === 'close' && typeof message.port === 'string') {
    await detachClient(socket, message.port);
    send(socket, { type: 'status', port: message.port, status: 'disconnected' });
    return;
  }
  if (message.type === 'close-port' && typeof message.port === 'string') {
    const session = sessions.get(message.port);
    if (!session || !session.clients.has(socket)) {
      send(socket, { type: 'error', message: `You are not connected to ${message.port}.` });
      return;
    }
    await releaseSession(session, true);
    return;
  }
  if (
    message.type === 'rename'
    && typeof message.port === 'string'
    && typeof message.name === 'string'
  ) {
    if (!clientSessions.get(socket)?.has(message.port)) {
      send(socket, { type: 'error', message: `You are not connected to ${message.port}.` });
      return;
    }
    const name = message.name.trim();
    if (name.length > 40) {
      send(socket, { type: 'error', message: 'Terminal names cannot exceed 40 characters.' });
      return;
    }
    try {
      await savePortName(message.port, name);
      broadcastSessions();
    } catch (error) {
      console.error(`Unable to save the name for ${message.port}:`, error);
      send(socket, { type: 'error', message: 'Unable to save the terminal name.' });
    }
    return;
  }
  if (message.type === 'write' && typeof message.port === 'string' && typeof message.data === 'string') {
    const session = sessions.get(message.port);
    if (!session || !session.clients.has(socket)) {
      send(socket, { type: 'error', message: `You are not connected to ${message.port}.` });
      return;
    }
    if (message.data.length > 16_384) {
      send(socket, { type: 'error', message: 'A single serial write cannot exceed 16,384 characters.' });
      return;
    }
    session.serial.write(message.data, (error) => {
      if (error) {
        send(socket, { type: 'error', message: `Write failed on ${message.port}: ${error.message}` });
        return;
      }
      const entry = record(session, 'tx', message.data);
      broadcast(session, { type: 'log', port: message.port, record: entry });
    });
    return;
  }
  send(socket, { type: 'error', message: 'Unsupported WebSocket message.' });
}

await mkdir(logDirectory, { recursive: true });
await loadPortNames();
httpServer.listen(port, host, () => {
  console.log(`Serial Console server listening at http://${host}:${port}`);
  console.log(`Serial logs are stored in ${logDirectory}`);
});

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => {
    httpServer.close();
    void Promise.all([...sessions.values()].map((session) => releaseSession(session))).then(() => process.exit(0));
  });
}
