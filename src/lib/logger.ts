import { pino } from 'pino'
import { config } from '../config.ts'

export const logger = pino(
  config.NODE_ENV === 'development'
    ? { level: 'info', transport: { target: 'pino-pretty', options: { colorize: true, ignore: 'pid,hostname' } } }
    : { level: 'info' },
)
