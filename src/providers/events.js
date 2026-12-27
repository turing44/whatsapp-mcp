import { jidNormalizedUser, WAProto, WAMessageStubType } from 'baileys'

const chatPattern = /^(?:\d+(?:-\d+)?@g\.us|\d+@(?:s\.whatsapp\.net|lid))$/
const maxTextLength = 65536

export function chatAddress(value) {
  const jid = jidNormalizedUser(value).replace(/@hosted$/, '@s.whatsapp.net').replace(/@hosted\.lid$/, '@lid')
  return jid.length <= 80 && chatPattern.test(jid) ? jid : undefined
}

export function phoneAddress(value) {
  const jid = chatAddress(value)
  return jid && !jid.endsWith('@g.us') ? jid : undefined
}

export function timestamp(value) {
  const seconds = Number(value)
  return Number.isSafeInteger(seconds) && seconds > 0 && seconds <= 9999999999 ? seconds : undefined
}

export function shortName(value) {
  if (typeof value !== 'string') return
  return value.replace(/[\x00-\x1f\x7f]/g, ' ').trim().slice(0, 120) || undefined
}

export function messageIdentity(key, metadata) {
  const chatId = metadata.address(key?.remoteJid, key?.remoteJidAlt)
  if (!chatId || typeof key.id !== 'string' || !key.id.length || key.id.length > 100 ||
      /[\x00-\x1f\x7f]/.test(key.id)) return
  return { chatId, id: key.id, isGroup: chatId.endsWith('@g.us') }
}

export function deletionEvent(key, metadata, sentAt) {
  const identity = messageIdentity(key, metadata)
  if (identity) return { ...identity, kind: 'delete', sentAt }
}

export function isRevoke(update) {
  return update?.messageStubType === WAMessageStubType.REVOKE
}

export function messageEvent(message, metadata) {
  if (!message?.key) return
  const key = message.key
  const identity = messageIdentity(key, metadata)
  const sentAt = timestamp(message.messageTimestamp)
  if (!identity || !sentAt || message.broadcast || message.isGroupStatus || message.statusKind) return

  const outer = message.message
  const content = outer?.deviceSentMessage?.message ?? outer
  if (outer?.ephemeralMessage || outer?.viewOnceMessage || outer?.viewOnceMessageV2 ||
      outer?.viewOnceMessageV2Extension || content?.ephemeralMessage || content?.viewOnceMessage ||
      content?.viewOnceMessageV2 || content?.viewOnceMessageV2Extension ||
      content?.groupStatusMessage || content?.groupStatusMessageV2) return
  if (isRevoke(message)) return { ...identity, kind: 'delete', sentAt }
  const protocol = content?.protocolMessage
  if (protocol?.type === WAProto.Message.ProtocolMessage.Type.REVOKE) {
    return deletionEvent({
      ...key,
      id: protocol.key?.id
    }, metadata, sentAt)
  }
  const extended = content?.extendedTextMessage
  if (metadata.disappearing(identity.chatId) || extended?.contextInfo?.expiration ||
      outer?.messageContextInfo?.expiration || content?.messageContextInfo?.expiration || message.ephemeralDuration ||
      message.ephemeralStartTimestamp || message.ephemeralOutOfSync || extended?.viewOnce) return
  const text = content?.conversation ?? extended?.text
  if (typeof text !== 'string' || !text.trim()) return
  const body = text.replaceAll('\0', '').slice(0, maxTextLength)
  if (!body.trim()) return

  const sender = key.fromMe ? null : identity.isGroup
    ? metadata.address(key.participant ?? message.participant, key.participantAlt)
    : identity.chatId
  if (sender === undefined) return
  const chatName = metadata.name(identity.chatId) ??
    (!identity.isGroup && !key.fromMe ? shortName(message.pushName) : undefined)
  return {
    ...identity,
    kind: 'message',
    sentAt,
    sender,
    text: body,
    ...(chatName ? { chatName } : {})
  }
}

// The phone-number JID and the LID can refer to the same contact. Resolve only
// aliases supplied by WhatsApp and bound memory use of the local metadata.
export function createMetadata() {
  const aliases = new Map()
  const labels = new Map()
  const expirations = new Map()

  function remember(map, key, value) {
    if (!map.has(key) && map.size >= 10000) map.delete(map.keys().next().value)
    map.set(key, value)
  }

  function alias(a, b) {
    if (!a || !b) return
    const lid = a.endsWith('@lid') ? a : b.endsWith('@lid') ? b : undefined
    const phone = a.endsWith('@s.whatsapp.net') ? a : b.endsWith('@s.whatsapp.net') ? b : undefined
    if (!lid || !phone || aliases.get(lid) === phone) return
    if (!labels.has(phone) && labels.has(lid)) remember(labels, phone, labels.get(lid))
    if (expirations.has(lid)) remember(expirations, phone, expirations.get(lid))
    remember(aliases, lid, phone)
  }
  function address(value, alternative) {
    const jid = chatAddress(value)
    if (!jid) return
    alias(jid, chatAddress(alternative))
    return aliases.get(jid) ?? jid
  }

  return {
    address,
    name: id => labels.get(id),
    disappearing: id => expirations.get(id) === true,
    mapping: ({ lid, pn }) => alias(chatAddress(lid), chatAddress(pn)),
    update(entries) {
      for (const chat of entries ?? []) {
        const id = address(chat?.id ?? chat?.jid, chat?.phoneNumber ?? chat?.pnJid ?? chat?.lid)
        if (!id) continue
        const title = shortName(chat.subject ?? chat.displayName ?? chat.name ?? chat.notify ?? chat.verifiedName)
        if (title) remember(labels, id, title)
        const seconds = chat.ephemeralExpiration ?? chat.ephemeralDuration
        if (seconds !== undefined || chat.ephemeralExpiration === null)
          remember(expirations, id, Number(seconds) > 0)
      }
    }
  }
}
