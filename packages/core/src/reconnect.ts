export type CloseAction =
  | { action: 'reconnect', delayMs: number }
  | { action: 'stop', status: 'needs_pairing' | 'stopped', reason: string }

export interface CloseInfo {
  code: number | undefined
  paired: boolean
  attempt: number // consecutive failures, starting at 0
}

const MAX_DELAY = 5 * 60_000
const MAX_UNPAIRED_ATTEMPTS = 3

// Codes match Baileys' DisconnectReason
export function onClose({ code, paired, attempt }: CloseInfo, random = Math.random): CloseAction {
  if (code === 401) return { action: 'stop', status: 'needs_pairing', reason: 'logged out from the phone or by WhatsApp' }
  if (code === 440) return { action: 'stop', status: 'stopped', reason: 'another instance is using this session' }
  if (code === 403) return { action: 'stop', status: 'stopped', reason: 'WhatsApp refused the connection, check the account on your phone' }
  if (code === 411) return { action: 'stop', status: 'needs_pairing', reason: 'multi-device mismatch' }

  // Expected straight after scanning the QR
  if (code === 515) return { action: 'reconnect', delayMs: 0 }

  // Never sit there minting new pairing sessions
  if (!paired && attempt >= MAX_UNPAIRED_ATTEMPTS) {
    return { action: 'stop', status: 'needs_pairing', reason: 'could not pair: QR not scanned in time, or WhatsApp unreachable' }
  }

  const base = Math.min(2000 * 2 ** attempt, MAX_DELAY)
  return { action: 'reconnect', delayMs: Math.round(base * (0.8 + random() * 0.2)) }
}
