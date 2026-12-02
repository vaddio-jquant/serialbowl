# SerialBowl

A web interface for connecting to serial devices. The Node service owns each serial connection, shares live output and input with connected browser clients, and periodically appends per-port JSONL logs under `logs/`.

## Requirements

- Node.js 20 or newer
- Access to the host's serial devices

## Run locally

```sh
npm install
npm run dev
```

By default, both services listen on all network interfaces. To connect from another device on the same network, open `http://<host-LAN-IP>:5173` (on Linux, `hostname -I` prints host addresses). Vite proxies API and WebSocket traffic to the serial service on port 3001. Allow ports 5173 and 3001 through the host firewall if needed. For a production build, run `npm run build`; `npm start` starts only the serial service.

Only expose SerialBowl on a trusted network: connected browser clients share access to open serial ports and can send data to them. Set `HOST` to a specific interface IP to restrict the serial service's binding. A port can only be opened at one baud rate at a time. Serial connections stay open on the host when browser clients disconnect; use **Close port** to close the hardware connection for all clients.

## Input and logs

- **Character** mode is the default and sends terminal input immediately, including Backspace and Tab.
- **Line** buffers typed input in the browser until Enter; Backspace edits the draft and Tab inserts a tab. Control keys such as Ctrl-C are passed through.
- Use **Rename** in an open terminal to set a saved display name for that serial port. Names are shared with connected clients and stored in `logs/port-names.json`; leave the name blank to revert to the port path.
- Received and transmitted serial data are written to `logs/<port>-<id>.jsonl` and flushed about once per second. Open terminal panes stay mounted while switching tabs, preserving their live scrollback. The selected terminal is remembered in the browser; after a page refresh, it restores up to 10,000 recent events (up to 10 MB of received text) into a 20,000-line scrollback. The server flushes pending log data before restoring it. The session log panel shows the latest 500 events. Set `SERIAL_LOG_DIR` to change the log directory.
- The default baud rate is 115200. Common baud rates can be selected in the UI.
