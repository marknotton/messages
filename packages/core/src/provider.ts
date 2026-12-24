export type ProviderStatus = 'connecting' | 'pairing' | 'connected' | 'needs_pairing' | 'stopped' | 'disabled'

export interface IncomingMessage {
  provider: string
  id: string
  chatId: string
  fromMe: boolean
  isSelfChat: boolean
  type: string
  sentAt: number
}

export interface HistoryBatch {
  chats: number
  contacts: number
  messages: number
  progress: number | null
}

export interface ProviderEvents {
  status: (status: ProviderStatus, detail?: string) => void
  qr: (qr: string) => void
  message: (message: IncomingMessage) => void
  history: (batch: HistoryBatch) => void
}

// Sending is deliberately absent until stage 4
export interface MessagingProvider {
  readonly id: string
  connect(): Promise<void>
  disconnect(): Promise<void>
  logout(): Promise<void>
  status(): ProviderStatus
  on<E extends keyof ProviderEvents>(event: E, listener: ProviderEvents[E]): void
}
