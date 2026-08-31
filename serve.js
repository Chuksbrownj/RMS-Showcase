const http = require('http');
const fs = require('fs');
const path = require('path');

const PORT = 8081;
const BACKEND_TARGET = { host: '127.0.0.1', port: 8080 };
const DIR = path.join(__dirname, 'frontend');

const MIME = {
  '.html': 'text/html',
  '.js': 'application/javascript',
  '.css': 'text/css',
  '.json': 'application/json',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
};

const server = http.createServer((req, res) => {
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

  let filePath = path.join(DIR, req.url === '/' ? 'index.html' : req.url);
  const ext = path.extname(filePath);
  const contentType = MIME[ext] || 'application/octet-stream';
  
  fs.readFile(filePath, (err, data) => {
    if (err) {
      // Try index.html for SPA routing
      fs.readFile(path.join(DIR, 'index.html'), (err2, data2) => {
        if (err2) {
          res.writeHead(404);
          res.end('Not Found');
        } else {
          res.writeHead(200, { 'Content-Type': 'text/html' });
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
      proxySocket.pipe(socket);
      socket.pipe(proxySocket);
    });
    proxyReq.on('error', () => {
      socket.destroy();
    });
    proxyReq.end();
  } else {
    socket.destroy();
  }
});

server.listen(PORT, () => {
  console.log(`Frontend server running at http://localhost:${PORT}/ (Proxying /api and /ws to :8080)`);
});
