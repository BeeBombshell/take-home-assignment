import { createServer } from 'node:http'

/** Serve a process health check independently of individual extraction outcomes. */
export function createHealthServer() {
  return createServer((request, response) => {
    if (request.method === 'GET' && request.url === '/health') {
      response.writeHead(200, { 'Content-Type': 'application/json' })
      response.end(JSON.stringify({ status: 'ok' }))
      return
    }

    response.writeHead(404).end()
  })
}
