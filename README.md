# Serial Desk

A localhost-first web interface for connecting to serial devices. The Node service owns each serial connection, shares live output and input with connected browser clients, and periodically appends per-port JSONL logs under `logs/`.

## Requirements

- Node.js 20 or newer
- Access to the host's serial devices

## Run locally

```sh
npm install
npm run dev
```

Open the Vite URL shown in the terminal. The serial service listens on `127.0.0.1:3001`; Vite proxies its API and WebSocket traffic. For a production build, run `npm run build`; `npm start` starts the serial service.

The service is bound to localhost by default. To expose it to other machines on a trusted network, set `HOST` to the desired interface and configure appropriate network access controls. Every connected browser client shares access to an open port. A port can only be opened at one baud rate at a time. Serial connections stay open on the host when browser clients disconnect; use **Close port** to close the hardware connection for all clients.

## Input and logs

- **Character** mode is the default and sends terminal input immediately, including Backspace and Tab.
- **Line** buffers typed input in the browser until Enter; Backspace edits the draft and Tab inserts a tab. Control keys such as Ctrl-C are passed through.
- Use **Rename** in an open terminal to set a saved display name for that serial port. Names are shared with connected clients and stored in `logs/port-names.json`; leave the name blank to revert to the port path.
- Received and transmitted serial data are written to `logs/<port>-<id>.jsonl` and flushed about once per second. Open terminal panes stay mounted while switching tabs, preserving their live scrollback. The selected terminal is remembered in the browser; after a page refresh, it restores up to 10,000 recent events (up to 10 MB of received text) into a 20,000-line scrollback. The server flushes pending log data before restoring it. The session log panel shows the latest 500 events. Set `SERIAL_LOG_DIR` to change the log directory.
- The default baud rate is 115200. Common baud rates can be selected in the UI.
