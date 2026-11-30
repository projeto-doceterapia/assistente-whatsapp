import { loadConfig, type AdapterConfig } from './config/config.js'
import { logger } from './config/logger.js'
import { buildServer } from './http/server.js'
import { MediaRefStore } from './media/mediaStore.js'
import { filterInbound } from './whatsapp/allowlist.js'
import { BaileysWaSocket } from './whatsapp/baileysSocket.js'
import { DisabledWaSocket } from './whatsapp/disabledSocket.js'
import type { RawInbound, SessionEvent, WaSocket } from './whatsapp/types.js'
import { WebhookForwarder } from './webhook/webhook.js'

async function main(): Promise<void> {
  const config: AdapterConfig = loadConfig()
  const media = new MediaRefStore(config.mediaTtlMs)
  let socket: WaSocket

  if (config.baileysEnabled) {
    const forwarder = new WebhookForwarder(config.webhookUrl, config.webhookSecret)

    // Created before onInbound so the handler can read the registry and the
    // paired account's own JID through it in the opt-in test mode.
    const baileys = new BaileysWaSocket(
      config.sessionDir,
      (raw) => onInbound(raw),
      (event) => onSession(event),
      config.mediaMaxBytes,
      config.discoverGroups,
      config.acceptOwnMessages,
    )

    const onInbound = async (raw: RawInbound): Promise<void> => {
      const result = filterInbound(raw, config.grupoJid, {
        acceptOwnMessages: config.acceptOwnMessages,
        isSelfSent: (id) => baileys.isSelfSent(id),
        ownJid: baileys.ownJid(),
      })
      if (!result.allowed) {
        // Dropped before any content touches a log or the webhook.
        logger.info({ reason: result.reason }, 'inbound dropped')
        return
      }
      const { needsMedia, ...message } = result.message
      const mediaRef = needsMedia ? media.issue(message.id) : null
      // Logs only the sender form and the message kind, never any jid, phone,
      // text or media, so an operator can confirm which sender form real
      // accounts produce without leaking content.
      logger.info({ senderKind: result.senderKind, kind: message.kind }, 'inbound forwarded')
      await forwarder.forward({ event: 'message', ...message, mediaRef }).catch((err) => {
        logger.error({ err, messageId: message.id }, 'failed to forward message')
      })
    }

    const onSession = async (event: SessionEvent): Promise<void> => {
      logger.info({ type: event.type }, 'session event')
      await forwarder.forward({ event: 'session', ...event }).catch((err) => {
        logger.error({ err, type: event.type }, 'failed to forward session event')
      })
    }

    if (config.grupoJid === '') {
      logger.warn('GRUPO_JID is empty: pair the account and pick the group; inbound messages are dropped until then')
    }
    if (config.discoverGroups) {
      logger.warn('DISCOVER_GROUPS=true: group ids and names will be logged; turn it off after copying GRUPO_JID')
    }
    if (config.acceptOwnMessages) {
      logger.warn('ACCEPT_OWN_MESSAGES=true: processing messages from the linked account; for single-number testing only, keep it off in normal operation')
    }
    await baileys.start()
    socket = baileys
  } else {
    logger.warn('BAILEYS_ENABLED=false; starting without a WhatsApp connection')
    socket = new DisabledWaSocket()
  }

  const app = buildServer({
    socket,
    media,
    adapterSecret: config.adapterSecret,
    sendAllowedJid: config.grupoJid,
  })

  await app.listen({ host: config.host, port: config.port })
  logger.info({ port: config.port }, 'adapter listening')
}

main().catch((err) => {
  logger.error({ err }, 'fatal startup error')
  process.exit(1)
})
