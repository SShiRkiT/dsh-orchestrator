/** Return text only for a direct user message. @returns {string|undefined} */
export function trustedUserMessageText(message) {
  if (message === null || typeof message !== 'object' || Array.isArray(message)) return undefined
  if (message.role !== 'user') return undefined
  const source = message.source
  if (source != null) {
    if (typeof source !== 'object' || Array.isArray(source)) return undefined
    if (source.kind !== 'user' || source.form !== undefined) return undefined
  }
  const content = message.content
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    const fragments = []
    for (const fragment of content) {
      if (typeof fragment === 'string') fragments.push(fragment)
      else if (fragment !== null && typeof fragment === 'object' &&
        fragment.type === 'text' && typeof fragment.text === 'string') fragments.push(fragment.text)
    }
    return fragments.join('\n')
  }
  if (content !== null && typeof content === 'object' &&
      content.type === 'text' && typeof content.text === 'string') return content.text
  return undefined
}

/** Look up a human message by session sequence (latest when omitted).
 * @param {object} session Root session. @param {number} [seq] Host event number.
 * @returns {{text: string, seq?: number}|undefined} Original text, if available.
 */
export function userSource(session, seq) {
  try {
    const log = session?.log
    if (Array.isArray(log)) {
      for (let i = log.length - 1; i >= 0; i--) {
        const event = log[i]
        if (event?.type !== 'user/message' || (seq !== undefined && event.seq !== seq)) continue
        const text = trustedUserMessageText(event.data?.message ?? event.data)
        if (text !== undefined) return { text, seq: event.seq }
      }
    }
    if (seq !== undefined) return
    const messages = session?.deriveMessages?.()
    for (let i = (messages?.length ?? 0) - 1; i >= 0; i--) {
      const text = trustedUserMessageText(messages[i])
      if (text !== undefined) return { text }
    }
  } catch {
    // The host may not have a readable history for this session.
  }
}
