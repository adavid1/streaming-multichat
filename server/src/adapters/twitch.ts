import { createRequire } from 'node:module'
import type { TwitchConfig } from '../../../shared/types.js'
import { type Connector, type ConnectorOptions, createStatusHolder, errorMessage } from './connector.js'

const tmi = loadTmiWithWsPackage()

/**
 * tmi.js uses `global.WebSocket` when it exists, and only falls back on the
 * `ws` package otherwise. Since Node 22 the global is undici's WebSocket: on a
 * dead connection (ping timeout), its close() waits for the kernel to give up
 * on TCP (~15 min with tcp_retries2 = 15) before tmi.js can reconnect, and the
 * chat stays silent while reported as connected. `ws` destroys the socket 30 s
 * after close(), so tmi.js reconnects within about a minute and a half.
 * The global is hidden only while tmi.js loads, then restored.
 */
function loadTmiWithWsPackage() {
  const require = createRequire(import.meta.url)
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'WebSocket')
  if (descriptor) delete (globalThis as { WebSocket?: unknown }).WebSocket
  try {
    return require('tmi.js')
  } finally {
    if (descriptor) Object.defineProperty(globalThis, 'WebSocket', descriptor)
  }
}

interface Tags {
  id?: string
  'display-name'?: string
  username?: string
  color?: string
  badges?: Record<string, string> | null
  'badge-info'?: Record<string, string> | null
  emotes?: Record<string, string[]> | null
}

/**
 * Twitch chat is read anonymously over IRC: it works whether or not the
 * stream is live, and tmi.js reconnects automatically.
 */
export function createTwitchConnector({
  channel,
  onMessage,
  onStatusChange,
}: ConnectorOptions & TwitchConfig): Connector {
  const normalizedChannel = channel.replace(/^#/, '').toLowerCase()
  const status = createStatusHolder('twitch', normalizedChannel, onStatusChange)

  const client = new tmi.Client({
    options: { skipUpdatingEmotesets: true },
    connection: { reconnect: true, secure: true, maxReconnectInterval: 30_000 },
    channels: [normalizedChannel],
  })

  client.on('message', (_channel: string, tags: Tags, message: string, self: boolean) => {
    if (self) return
    try {
      const subscriberMonths = parseInt(tags['badge-info']?.subscriber ?? tags.badges?.subscriber ?? '', 10)
      onMessage({
        id: tags.id ? `tw-${tags.id}` : undefined,
        username: tags['display-name'] || tags.username || 'unknown',
        message,
        badges: tags.badges ? Object.keys(tags.badges) : [],
        color: tags.color || null,
        raw: {
          tags,
          badges: tags.badges,
          subscriptionMonths: Number.isNaN(subscriberMonths) ? null : subscriberMonths,
        },
      })
    } catch (error) {
      console.error('[twitch] message processing error:', errorMessage(error))
    }
  })

  client.on('connecting', () => status.set('connecting', 'Connecting to Twitch IRC...'))
  client.on('reconnect', () => status.set('connecting', 'Reconnecting to Twitch IRC...'))
  client.on('connected', () => status.set('connected', `Connected to #${normalizedChannel}`))
  client.on('disconnected', (reason: string) =>
    status.set('connecting', `Disconnected (${reason}), reconnecting...`),
  )

  let running = false

  // tmi.js reconnects by itself (reconnect: true, unlimited attempts), even when
  // the very first connection fails: never call connect() while it is
  // reconnecting, or a second socket is opened and every message is duplicated.
  const connect = async () => {
    try {
      await client.connect()
    } catch (error) {
      status.set('error', `Twitch IRC connection failed (${errorMessage(error)}), retrying...`)
    }
  }

  return {
    start() {
      if (running) return
      running = true
      void connect()
    },
    async stop() {
      running = false
      try {
        await client.disconnect()
      } catch {
        // already disconnected
      }
    },
    async refresh() {
      // Only act when the client is really idle: closed, with no reconnect pending
      if (!running || client.readyState() !== 'CLOSED' || client.reconnecting) return
      await connect()
    },
    getStatus: status.get,
  }
}
