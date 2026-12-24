import {
  getContentType,
  jidNormalizedUser,
  normalizeMessageContent,
  proto,
  type BaileysEventMap,
  type WAMessage
} from 'baileys'
import type { MessageData, MessageStatus, ProviderChange } from '@messages/core'

const types: Record<string, string> = {
  conversation: 'text', extendedTextMessage: 'text', imageMessage: 'image', videoMessage: 'video',
  ptvMessage: 'video', audioMessage: 'audio', documentMessage: 'document', stickerMessage: 'sticker',
  locationMessage: 'location', liveLocationMessage: 'location', contactMessage: 'contact',
  contactsArrayMessage: 'contact', pollCreationMessage: 'poll', pollCreationMessageV2: 'poll', pollCreationMessageV3: 'poll'
}

const statuses: Record<number, MessageStatus> = { 0: 'failed', 2: 'sent', 3: 'delivered', 4: 'read', 5: 'played' }

export const toMillis = (value: unknown) => Number((value as any)?.toString() ?? 0) * 1000
const user = (jid: string | null | undefined) => (jid ? jidNormalizedUser(jid) : '')
// Status updates and newsletters aren't conversations
const isChat = (jid: string) => /@(s\.whatsapp\.net|lid|g\.us)$/.test(jid)

export function normalizeMessage(message: WAMessage, live: boolean): ProviderChange[] {
  const chatId = user(message.key.remoteJid)
  const id = message.key.id
  if (!id || !isChat(chatId)) return []

  const content = normalizeMessageContent(message.message)
  const key = message.key as typeof message.key & { remoteJidAlt?: string, participantAlt?: string }
  const fromMe = Boolean(key.fromMe)
  const at = toMillis(message.messageTimestamp)
  const isGroup = chatId.endsWith('@g.us')
  const senderId = fromMe ? null : isGroup ? user(key.participant ?? message.participant) || null : chatId

  const protocol = content?.protocolMessage
  if (protocol?.key?.id) {
    if (protocol.type === proto.Message.ProtocolMessage.Type.REVOKE) return [{ kind: 'delete', chatId, id: protocol.key.id, at }]
    const edited = textOf(normalizeMessageContent(protocol.editedMessage))
    return edited === null ? [] : [{ kind: 'edit', chatId, id: protocol.key.id, body: edited, at }]
  }
  if (content?.reactionMessage?.key?.id) {
    return [{ kind: 'reaction', chatId, id: content.reactionMessage.key.id, senderId, emoji: content.reactionMessage.text || null, at }]
  }

  const contentType = content ? getContentType(content) : undefined
  // Key distribution and similar housekeeping
  if (!contentType || contentType === 'senderKeyDistributionMessage' || contentType === 'protocolMessage') return []

  const part = (content as any)[contentType]
  const type = types[contentType] ?? 'unknown'
  const data: MessageData = {
    id,
    chatId,
    chatAltId: isGroup ? undefined : user(key.remoteJidAlt) || undefined,
    senderId,
    senderAltId: fromMe ? undefined : user(isGroup ? key.participantAlt : key.remoteJidAlt) || undefined,
    senderName: fromMe ? undefined : message.pushName ?? undefined,
    fromMe,
    type: type === 'audio' && part?.ptt ? 'voice' : type,
    body: textOf(content),
    quotedId: part?.contextInfo?.stanzaId ?? undefined,
    sentAt: at,
    status: fromMe ? statuses[message.status ?? -1] : undefined,
    media: ['image', 'video', 'audio', 'document', 'sticker'].includes(type)
      ? {
          mime: part?.mimetype ?? null,
          size: part?.fileLength ? Number(part.fileLength.toString()) : null,
          filename: part?.fileName ?? null,
          seconds: part?.seconds ?? null
        }
      : undefined
  }
  return [{ kind: 'message', message: data, live }]
}

function textOf(content: proto.IMessage | null | undefined): string | null {
  if (!content) return null
  return content.conversation
    || content.extendedTextMessage?.text
    || content.imageMessage?.caption
    || content.videoMessage?.caption
    || content.documentMessage?.caption
    || content.locationMessage?.name
    || content.contactMessage?.displayName
    || content.pollCreationMessage?.name
    || content.pollCreationMessageV3?.name
    || null
}

export function normalizeContacts(contacts: any[]): ProviderChange[] {
  return contacts.flatMap((contact): ProviderChange[] => {
    const ids = [contact.phoneNumber, contact.id, contact.lid].map(user).filter(isChat)
    if (!ids.length) return []
    const [id, altId] = [...new Set(ids)]
    return [{ kind: 'contact', contact: { id, altId, savedName: contact.name ?? undefined, pushName: contact.notify ?? contact.verifiedName ?? undefined } }]
  })
}

export function normalizeChats(chats: any[]): ProviderChange[] {
  return chats.flatMap((chat): ProviderChange[] => {
    const id = user(chat.id)
    if (!isChat(id)) return []
    const altId = [chat.pnJid, chat.lidJid].map(user).find((other) => other && other !== id)
    const title = chat.name ?? chat.subject ?? undefined
    return [{ kind: 'chat', chat: { id, altId, title, isGroup: id.endsWith('@g.us') } }]
  })
}

export function normalizeHistory(history: BaileysEventMap['messaging-history.set']): ProviderChange[] {
  return [
    ...(history.lidPnMappings ?? []).map((m): ProviderChange => ({ kind: 'link', id: user(m.pn), altId: user(m.lid) })),
    ...normalizeContacts(history.contacts),
    ...normalizeChats(history.chats),
    ...history.messages.flatMap((message) => normalizeMessage(message, false))
  ]
}

export function normalizeUpdates(updates: BaileysEventMap['messages.update']): ProviderChange[] {
  return updates.flatMap(({ key, update }): ProviderChange[] => {
    const chatId = user(key.remoteJid)
    const id = key.id
    if (!id || !isChat(chatId)) return []
    const at = update.messageTimestamp ? toMillis(update.messageTimestamp) : Date.now()
    const edited = (update.message as any)?.editedMessage?.message
    if (edited) {
      const body = textOf(normalizeMessageContent(edited))
      return body === null ? [] : [{ kind: 'edit', chatId, id, body, at }]
    }
    // 1 is Baileys' stub type for "deleted for everyone"
    if (update.messageStubType === 1 && update.message === null) return [{ kind: 'delete', chatId, id, at }]
    const status = statuses[update.status ?? -1]
    return status ? [{ kind: 'receipt', chatId, id, status, at }] : []
  })
}
