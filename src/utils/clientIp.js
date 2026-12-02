import proxyaddr from 'proxy-addr';

// Same rule Express applies for `app.set('trust proxy', <number>)`: the socket
// peer and the (hops - 1) addresses before it are proxies we operate; the first
// address further left is the real client. Anything the client wrote to the left
// of that in X-Forwarded-For is spoofable and ignored.
export function hopCountTrust(hops) {
  return (_addr, index) => index < hops;
}

// Client IP for any Node IncomingMessage (e.g. `socket.request` in Socket.IO).
// Socket.IO's `socket.handshake.address` is the raw TCP peer and ignores
// X-Forwarded-For, so behind a proxy it is the proxy's IP for every user.
export function getClientIp(req, hops) {
  return proxyaddr(req, hopCountTrust(hops)) ?? 'unknown';
}