// Tiny dev proxy: serves admin-web/dist on :8080, forwards /api and /ws
// to admin-api on :8008. Run with: node dev-proxy.cjs
const http = require('http')
const fs = require('fs')
const path = require('path')

const ADMIN_API = 'http://localhost:8008'
const DIST = path.join(__dirname, 'dist')
const PORT = 8080

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js':   'application/javascript',
  '.css':  'text/css',
  '.json': 'application/json',
  '.svg':  'image/svg+xml',
  '.png':  'image/png',
  '.ico':  'image/x-icon',
}

function serveStatic(req, res) {
  let urlPath = req.url.split('?')[0]
  if (urlPath === '/') urlPath = '/index.html'
  let filePath = path.join(DIST, urlPath)
  if (!filePath.startsWith(DIST)) {
    res.writeHead(403); res.end('forbidden'); return
  }
  fs.stat(filePath, (err, st) => {
    if (err || !st.isFile()) {
      // SPA fallback
      filePath = path.join(DIST, 'index.html')
    }
    fs.readFile(filePath, (e2, data) => {
      if (e2) { res.writeHead(500); res.end('err'); return }
      const ext = path.extname(filePath)
      res.writeHead(200, { 'content-type': MIME[ext] || 'application/octet-stream' })
      res.end(data)
    })
  })
}

function proxyHttp(req, res) {
  const target = ADMIN_API + req.url
  const opts = {
    method: req.method,
    headers: { ...req.headers, host: new URL(ADMIN_API).host },
  }
  const upstream = http.request(target, opts, (ur) => {
    res.writeHead(ur.statusCode, ur.headers)
    ur.pipe(res)
  })
  upstream.on('error', (e) => {
    if (e.code === 'ECONNRESET' || e.code === 'EPIPE') {
      // Connection died mid-request; nothing more to do.
      try { res.end() } catch (_) {}
      return
    }
    try {
      res.writeHead(502, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: `proxy: ${e.message}` }))
    } catch (_) { /* socket already gone */ }
  })
  req.on('error', (e) => {
    if (e.code === 'ECONNRESET' || e.code === 'EPIPE') return
    console.error('req error:', e.code, e.message)
  })
  req.pipe(upstream)
}

function proxyWs(req, socket, head) {
  // Manual WebSocket upgrade tunneling.
  const target = new URL(ADMIN_API)
  const upstream = http.request({
    host: target.hostname,
    port: target.port,
    method: 'GET',
    path: req.url,
    headers: { ...req.headers, host: target.host },
  })
  upstream.on('upgrade', (ur, sock, hdr) => {
    socket.write([
      'HTTP/1.1 101 Switching Protocols',
      ...Object.entries(ur.headers).map(([k, v]) => `${k}: ${v}`),
      '', '',
    ].join('\r\n'))
    sock.pipe(socket)
    socket.pipe(sock)
  })
  upstream.on('error', (e) => {
    socket.destroy()
    console.error('ws proxy error:', e.message)
  })
  upstream.end()
}

const server = http.createServer((req, res) => {
  if (req.url.startsWith('/api/') || req.url === '/healthz') {
    return proxyHttp(req, res)
  }
  return serveStatic(req, res)
})

// Swallow EPIPE/ECONNRESET from stale sockets — the proxy should stay alive
// when an upstream connection (admin-api) goes away mid-stream.
server.on('clientError', (err, socket) => {
  if (err.code === 'ECONNRESET' || err.code === 'EPIPE') {
    try { socket.destroy() } catch (_) {}
  } else {
    console.error('clientError:', err.code, err.message)
    try { socket.end('HTTP/1.1 400 Bad Request\r\n\r\n') } catch (_) {}
  }
})

server.on('upgrade', (req, socket, head) => {
  // Also harden against EPIPE on the raw upgrade socket.
  socket.on('error', (err) => {
    if (err.code !== 'EPIPE' && err.code !== 'ECONNRESET') {
      console.error('upgrade socket error:', err.code, err.message)
    }
  })
  if (req.url.startsWith('/ws/')) {
    proxyWs(req, socket, head)
  } else {
    socket.destroy()
  }
})

server.listen(PORT, () => {
  console.log(`admin-web + proxy listening on http://localhost:${PORT}`)
  console.log(`  → static:    ${DIST}`)
  console.log(`  → api proxy: ${ADMIN_API}`)
})