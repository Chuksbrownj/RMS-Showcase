const http = require('http');
const fs = require('fs');
const path = require('path');

const PORT = 8082;
const BACKEND_TARGET = { host: '127.0.0.1', port: 8080 };
const DIR = path.join(__dirname, '..', 'frontend');

const MIME = {
  '.html': 'text/html',
  '.js': 'application/javascript',
  '.css': 'text/css',
  '.json': 'application/json',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.wav': 'audio/wav',
  '.mp3': 'audio/mpeg',
};

const server = http.createServer((req, res) => {
  // Prevent unhandled socket errors from crashing the server
  req.on('error', () => {});
  if (req.socket) req.socket.on('error', () => {});
  res.on('error', () => {});

  // Proxy API and health requests to backend
  if (req.url.startsWith('/api/') || req.url === '/health') {
    const proxyReq = http.request(
      {
        host: BACKEND_TARGET.host,
        port: BACKEND_TARGET.port,
        path: req.url,
        method: req.method,
        headers: req.headers,
      },
      (proxyRes) => {
        res.writeHead(proxyRes.statusCode, proxyRes.headers);
        proxyRes.pipe(res, { end: true });
      }
    );
    proxyReq.on('error', (err) => {
      res.writeHead(502, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Backend gateway error: ' + err.message }));
    });
    req.pipe(proxyReq, { end: true });
    return;
  }

  // Parse URL pathname to strip query parameters (e.g., /js/main.js?v=2)
  const urlObj = new URL(req.url, 'http://127.0.0.1');
  let pathname = decodeURIComponent(urlObj.pathname);
  if (pathname === '/') pathname = '/index.html';

  const filePath = path.join(DIR, pathname);
  const ext = path.extname(filePath).toLowerCase();
  const contentType = MIME[ext] || 'application/octet-stream';
  
  fs.readFile(filePath, (err, data) => {
    if (err) {
      // If requesting a specific asset (e.g. .js, .css, .png), do NOT serve HTML fallback
      if (ext && ext !== '.html') {
        res.writeHead(404, { 'Content-Type': 'text/plain' });
        return res.end(`Asset not found: ${pathname}`);
      }

      // SPA fallback to index.html for page routes
      fs.readFile(path.join(DIR, 'index.html'), (err2, data2) => {
        if (err2) {
          res.writeHead(404, { 'Content-Type': 'text/plain' });
          res.end('Not Found');
        } else {
          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
          res.end(data2);
        }
      });
    } else {
      res.writeHead(200, { 'Content-Type': contentType });
      res.end(data);
    }
  });
});

// Handle WebSocket upgrade proxy
server.on('upgrade', (req, socket, head) => {
  req.on('error', () => {});
  socket.on('error', () => {});
  
  if (req.url.startsWith('/ws')) {
    const proxyReq = http.request({
      host: BACKEND_TARGET.host,
      port: BACKEND_TARGET.port,
      path: req.url,
      method: 'GET',
      headers: req.headers,
    });
    proxyReq.on('upgrade', (proxyRes, proxySocket, proxyHead) => {
        socket.write(
          `HTTP/${proxyRes.httpVersion} ${proxyRes.statusCode} ${proxyRes.statusMessage}\r\n` +
          Object.keys(proxyRes.headers)
            .map((key) => `${key}: ${proxyRes.headers[key]}`)
            .join('\r\n') +
          '\r\n\r\n'
        );
        if (proxyHead && proxyHead.length) socket.write(proxyHead);
        proxySocket.pipe(socket);
        socket.pipe(proxySocket);
      });
      
      proxyReq.on('response', (proxyRes) => {
        socket.write(
          `HTTP/${proxyRes.httpVersion} ${proxyRes.statusCode} ${proxyRes.statusMessage}\r\n` +
          Object.keys(proxyRes.headers)
            .map((key) => `${key}: ${proxyRes.headers[key]}`)
            .join('\r\n') +
          '\r\n\r\n'
        );
        proxyRes.pipe(socket);
      });
      
      proxyReq.on('error', () => {
        socket.destroy();
      });
      
      if (typeof head !== 'undefined' && head && head.length) proxyReq.write(head);
      proxyReq.end();
  } else {
    socket.destroy();
  }
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`Frontend server running at http://0.0.0.0:${PORT}/ (Proxying /api and /ws to :8080)`);
  console.log(`LAN access:    http://192.168.137.153:${PORT}/`);
  console.log(`Peer tunnel:   supervised by server.exe — see server logs for the access link`);
});
