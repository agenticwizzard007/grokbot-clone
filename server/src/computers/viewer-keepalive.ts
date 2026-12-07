import { WebSocket } from 'ws';

/** Keep an idle screen alive through proxies and close half-open viewers after a missed pong. */
export function keepViewerAlive(client: WebSocket, intervalMs = 25_000): void {
  let alive = true;
  const pong = () => { alive = true; };
  client.on('pong', pong);
  const timer = setInterval(() => {
    if (client.readyState !== WebSocket.OPEN) return;
    if (!alive) { client.terminate(); return; }
    alive = false;
    client.ping();
  }, intervalMs).unref();
  client.once('close', () => { clearInterval(timer); client.off('pong', pong); });
}
