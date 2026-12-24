import net from 'node:net';
import type { Server } from 'node:http';

import { WebSocketServer, type WebSocket } from 'ws';

import { log, reason } from './log';
import type { QemuRunner } from './qemu';

/**
 * WebSocket do console no mesmo caminho da API de controle: a API do DeepLook continua fazendo
 * /vncproxy -> /vncwebsocket. O noVNC fala RFB direto com o QEMU; aqui so transportamos os bytes.
 * O QEMU escuta o VNC num socket Unix dentro da pasta da VM; nada fica exposto em TCP.
 */
export function attachVnc(server: Server, runner: QemuRunner): void {
  const wss = new WebSocketServer({
    noServer: true,
    perMessageDeflate: false,
    clientTracking: false,
    maxPayload: 64 * 1024 * 1024,
    handleProtocols: (protocols) => (protocols.has('binary') ? 'binary' : false),
  });

  server.on('upgrade', (req, socket, head) => {
    let url: URL;
    try {
      url = new URL(req.url ?? '/', 'http://runner');
    } catch {
      socket.destroy();
      return;
    }
    const match = /\/api2\/json\/nodes\/[^/]+\/qemu\/(\d+)\/vncwebsocket$/.exec(url.pathname);
    if (!match) {
      socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    const vmid = Number(match[1]);
    const ticket = url.searchParams.get('vncticket') ?? '';
    let target: string;
    try {
      target = runner.vncTarget(vmid, ticket);
    } catch (err) {
      log.warn(`VNC da VM ${vmid} refused: ${reason(err)}`);
      socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }

    wss.handleUpgrade(req, socket, head, (ws) => {
      ws.once('close', runner.consoleOpened(vmid));
      bridge(ws, vmid, target);
    });
  });
}

function bridge(ws: WebSocket, vmid: number, target: string): void {
  const tcp = net.createConnection({ path: target });
  let open = false;
  const pending: Buffer[] = [];

  const close = (code: number, reasonText: string) => {
    try {
      if (ws.readyState === ws.OPEN || ws.readyState === ws.CONNECTING) ws.close(code, reasonText);
    } catch {
      /* noop */
    }
    tcp.destroy();
  };

  tcp.once('connect', () => {
    open = true;
    for (const chunk of pending) tcp.write(chunk);
    pending.length = 0;
    log.info(`VNC da VM ${vmid} conectado`);
  });
  tcp.on('data', (data) => {
    if (ws.readyState === ws.OPEN) ws.send(data, { binary: true });
  });
  tcp.on('error', (err) => {
    log.warn(`VNC da VM ${vmid}: ${reason(err)}`);
    close(1011, 'erro no VNC');
  });
  tcp.on('close', () => close(1000, ''));

  ws.on('message', (data, isBinary) => {
    const buffer = Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer);
    if (!isBinary) return; // o noVNC so manda RFB binario
    if (open) tcp.write(buffer);
    else pending.push(buffer);
  });
  ws.on('close', () => tcp.destroy());
  ws.on('error', (err) => {
    log.warn(`VNC WebSocket da VM ${vmid}: ${reason(err)}`);
    tcp.destroy();
  });
}
