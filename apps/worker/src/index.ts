import { createHealthServer } from './health-server.js'

createHealthServer().listen(Number(process.env.PORT ?? 3002), '0.0.0.0')
