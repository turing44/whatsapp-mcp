import { jidNormalizedUser, WAProto, WAMessageStubType } from 'baileys'

const chatPattern = /^(?:\d+(?:-\d+)?@g\.us|\d+@(?:s\.whatsapp\.net|lid))$/
const maxTextLength = 65536

export function chatAddress(value) {
  if (typeof value !== 'string') return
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
  const chatId = chatAddress(key?.remoteJid)
  if (!chatId || typeof key.id !== 'string' || !key.id.length || key.id.length > 100 ||
      /[\x00-\x1f\x7f]/.test(key.id)) return
  metadata.address(chatId, key?.remoteJidAlt)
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
  const resolvedChat = metadata.address(identity.chatId)
  if (metadata.disappearing(resolvedChat) || extended?.contextInfo?.expiration ||
      outer?.messageContextInfo?.expiration || content?.messageContextInfo?.expiration || message.ephemeralDuration ||
      message.ephemeralStartTimestamp || message.ephemeralOutOfSync || extended?.viewOnce) return
  const text = content?.conversation ?? extended?.text
  if (typeof text !== 'string' || !text.trim()) return
  const body = text.replaceAll('\0', '').slice(0, maxTextLength)
  if (!body.trim()) return

  const sender = key.fromMe ? null : identity.isGroup
    ? phoneAddress(key.participant ?? message.participant)
    : identity.chatId
  if (sender === undefined) return
  if (identity.isGroup && sender) metadata.address(sender, key.participantAlt)
  const savedName = metadata.saved(identity.isGroup ? sender : resolvedChat)
  const chatName = metadata.name(resolvedChat) ??
    (!identity.isGroup && !key.fromMe ? shortName(message.pushName) : undefined)
  return {
    ...identity,
    kind: 'message',
    sentAt,
    sender,
    text: body,
    ...(savedName ? { savedName } : {}),
    ...(chatName ? { chatName } : {})
  }
}

// The phone-number JID and the LID can refer to the same contact. Resolve only
// aliases supplied by WhatsApp and bound memory use of the local metadata.
export function createMetadata(onMapping = () => true) {
  const aliases = new Map()
  const lids = new Map()
  const labels = new Map()
  const saved = new Map()
  const expirations = new Map()

  function remember(map, key, value) {
    if (!map.has(key) && map.size >= 10000) map.delete(map.keys().next().value)
    map.set(key, value)
  }

  function alias(a, b) {
    if (!a || !b) return
    const lid = a.endsWith('@lid') ? a : b.endsWith('@lid') ? b : undefined
    const phone = a.endsWith('@s.whatsapp.net') ? a : b.endsWith('@s.whatsapp.net') ? b : undefined
    if (!lid || !phone) return
    let entry = aliases.get(lid)
    if ((entry && entry.phone !== phone) || (lids.has(phone) && lids.get(phone) !== lid)) return
    if (!entry) {
      if (aliases.size >= 10000) {
        const [oldLid, old] = aliases.entries().next().value
        aliases.delete(oldLid)
        lids.delete(old.phone)
      }
      if (!labels.has(phone) && labels.has(lid)) remember(labels, phone, labels.get(lid))
      if (!saved.has(phone) && saved.has(lid)) remember(saved, phone, saved.get(lid))
      if (expirations.has(lid)) remember(expirations, phone, expirations.get(lid))
      entry = { phone, reported: false }
      aliases.set(lid, entry)
      lids.set(phone, lid)
    }
    if (!entry.reported) entry.reported = onMapping({ kind: 'mapping', lid, pn: phone })
  }
  function address(value, alternative) {
    const jid = chatAddress(value)
    if (!jid) return
    alias(jid, chatAddress(alternative))
    const lid = lids.get(jid) ?? jid
    const entry = aliases.get(lid)
    if (entry && !entry.reported) alias(lid, entry.phone)
    return entry?.phone ?? jid
  }

  return {
    address,
    name: id => labels.get(id),
    saved: id => saved.get(aliases.get(id)?.phone ?? id),
    contacts(entries, snapshot = false) {
      const changes = new Map()
      for (const contact of entries ?? []) {
        const id = phoneAddress(contact?.id)
        const label = shortName(contact?.name)
        if (!id || !label || label === contact.username) continue
        const alt = phoneAddress(id.endsWith('@lid') ? contact.phoneNumber : contact.lid)
        const primary = address(id)
        remember(saved, primary, label)
        changes.set(primary, label)
        // Un refresco no debe crear equivalencias para toda la agenda.
        if (snapshot && alt && id.endsWith('@lid') !== alt.endsWith('@lid') &&
            !aliases.has(id) && !lids.has(id) && !aliases.has(alt) && !lids.has(alt)) {
          remember(saved, alt, label)
          changes.set(alt, label)
        }
      }
      return Array.from(changes, ([id, name]) => ({ id, name }))
    },
    disappearing: id => expirations.get(id) === true,
    mapping: mapping => alias(chatAddress(mapping?.lid), chatAddress(mapping?.pn)),
    update(entries, contacts = false) {
      for (const chat of entries ?? []) {
        const primary = chatAddress(chat?.id ?? chat?.jid)
        if (!primary) continue
        const alternative = primary.endsWith('@lid') ? chat?.phoneNumber ?? chat?.pnJid : chat?.lid ?? chat?.lidJid
        const id = address(primary, alternative)
        if (!id) continue
        const title = contacts ? shortName(chat.notify) ?? shortName(chat.verifiedName)
          : shortName(chat.subject) ?? shortName(chat.displayName) ?? shortName(chat.name) ??
            shortName(chat.notify) ?? shortName(chat.verifiedName)
        if (title) remember(labels, id, title)
        const seconds = chat.ephemeralExpiration ?? chat.ephemeralDuration
        if (seconds !== undefined || chat.ephemeralExpiration === null)
          remember(expirations, id, Number(seconds) > 0)
      }
    }
  }
}
