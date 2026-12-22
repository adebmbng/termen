// Runs a shell in termen and xterm.js side by side: npm run demo [-- command args...]
import { readFile } from 'node:fs/promises';
import { chmodSync, existsSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import path from 'node:path';
import pty from 'node-pty';
import { WebSocketServer } from 'ws';

const root = path.join(import.meta.dirname, '..');
const port = Number(process.env.PORT) || 4455;
const [command = process.env.SHELL || 'sh', ...args] = process.argv.slice(2);
const xterm = path.dirname(createRequire(import.meta.url).resolve('@xterm/xterm/package.json'));
const files = { '/': 'demo/index.html', '/termen/termen.global.js': 'dist/termen.global.js' };
const types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css' };
// npm can drop the executable bit of node-pty's macOS helper.
const helper = path.join(root, `node_modules/node-pty/prebuilds/darwin-${process.arch}/spawn-helper`);
if (existsSync(helper)) chmodSync(helper, 0o755);

const server = createServer(async (req, res) => {
  const url = req.url.split('?')[0];
  const file = files[url] ? path.join(root, files[url])
    : ['/xterm/lib/xterm.js', '/xterm/css/xterm.css'].includes(url) ? path.join(xterm, url.slice(7)) : undefined;
  if (!file) { res.writeHead(404).end(); return; }
  res.writeHead(200, { 'content-type': types[path.extname(file)] }).end(await readFile(file));
});
// The socket controls a shell, so refuse other websites and rebound host names.
const hosts = [`localhost:${port}`, `127.0.0.1:${port}`];
const verifyClient = ({ origin, req }) => hosts.includes(req.headers.host) && origin === `http://${req.headers.host}`;
new WebSocketServer({ server, verifyClient }).on('connection', socket => {
  const proc = pty.spawn(command, args, { name: 'xterm-256color', cols: 80, rows: 24, cwd: process.cwd(), env: process.env });
  proc.onData(data => { if (socket.readyState === 1) socket.send(data); });
  proc.onExit(() => socket.close());
  socket.on('message', raw => {
    const message = JSON.parse(raw);
    if (message.size) proc.resize(message.size.cols, message.size.rows);
    if (message.data) proc.write(message.data);
  });
  socket.on('close', () => { try { proc.kill(); } catch {} });
});
server.listen(port, '127.0.0.1', () => console.log(`http://localhost:${port} running ${command}`));
