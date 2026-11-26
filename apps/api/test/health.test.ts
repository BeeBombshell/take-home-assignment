import { once } from 'node:events'
import type { AddressInfo } from 'node:net'
import { createDatabase } from '@lomi/db'
import pino from 'pino'
import { expect, test } from 'vitest'
import { createApp } from '../src/app.js'

test('API responds to the health check', async () => {
  const db = createDatabase('postgresql://localhost/unused')
  const app = createApp({
    db,
    documentTypes: new Set(),
    enqueue: async () => {},
    logger: pino({ level: 'silent' }),
  })
  await using server = app.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const { port } = server.address() as AddressInfo

  const response = await fetch(`http://127.0.0.1:${port}/health`)

  expect(response.status).toBe(200)
  expect(await response.json()).toEqual({ status: 'ok' })
  await db.$disconnect()
})
