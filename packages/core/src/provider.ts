export type ProviderStatus = 'connecting' | 'pairing' | 'connected' | 'needs_pairing' | 'stopped' | 'disabled'

export type MessageStatus = 'failed' | 'sent' | 'delivered' | 'read' | 'played'

export interface MediaInfo {
  mime: string | null
  size: number | null
  filename: string | null
  seconds: number | null
}

export interface ContactData {
  id: string
  altId?: string // the same person under another id (phone number <-> LID)
  savedName?: string
  pushName?: string
}

export interface ChatData {
  id: string
  altId?: string
  title?: string
  isGroup: boolean
}

export interface MessageData {
  id: string
  chatId: string
  chatAltId?: string
  senderId: string | null // null when it's you
  senderAltId?: string
  senderName?: string
  fromMe: boolean
  type: string
  body: string | null
  quotedId?: string
  sentAt: number // ms
  status?: MessageStatus
  media?: MediaInfo
}

// Everything a provider can tell the archive
export type ProviderChange =
  | { kind: 'contact', contact: ContactData }
  | { kind: 'chat', chat: ChatData }
  | { kind: 'message', message: MessageData, live: boolean }
  | { kind: 'edit', chatId: string, id: string, body: string, at: number }
  | { kind: 'delete', chatId: string, id: string, at: number }
  | { kind: 'reaction', chatId: string, id: string, senderId: string | null, emoji: string | null, at: number }
  | { kind: 'receipt', chatId: string, id: string, status: MessageStatus, recipientId?: string, at: number }
  | { kind: 'link', id: string, altId: string }
  | { kind: 'media', chatId: string, id: string, path: string }

export interface ProviderEvents {
  status: (status: ProviderStatus, detail?: string) => void
  qr: (qr: string) => void
  changes: (changes: ProviderChange[]) => void
  self: (ids: string[]) => void
}

export interface MessagingProvider {
  readonly id: string
  connect(): Promise<void>
  disconnect(): Promise<void>
  logout(): Promise<void>
  status(): ProviderStatus
  newMessageId(): string
  sendText(chatId: string, text: string, messageId: string): Promise<void>
  // Returns [lid, phone number id] pairs for whichever ids it can match
  resolveIds(ids: string[]): Promise<[string, string][]>
  on<E extends keyof ProviderEvents>(event: E, listener: ProviderEvents[E]): void
}
