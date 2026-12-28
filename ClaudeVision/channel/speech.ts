/**
 * Writes down what the user said, with Whisper on this machine.
 *
 * The sound does not leave the house, is only ever held in memory, and neither it nor the text is logged.
 */

const URL_BASE = process.env.VISIONCLAUDE_STT_URL ?? 'http://127.0.0.1:8863'
const TIMEOUT_MS = 10_000
export const MAX_AUDIO_BYTES = 8 * 1024 * 1024
const NAMES = ['Claude', 'Spotify'] // speech recognition would otherwise turn these into ordinary words

/** It leaves memory when idle; this brings it back before the first words are said. */
export function warmUpSpeech() {
  void fetch(`${URL_BASE}/health`).catch(() => {})
}

/** Given a clip without clear speech, Whisper recites the hotwords instead. */
function repeatsHotwords(text: string): boolean {
  const words = text.match(/[\p{L}\p{N}]+/gu) ?? []
  return words.length > 1 && words.every(word => NAMES.some(name => name.toLowerCase() === word.toLowerCase()))
}

/** Null when there is no transcription. */
export async function transcribe(audio: Buffer, signal: AbortSignal): Promise<string | null> {
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(new URL(URL_BASE).hostname)) throw new Error('speech recognition must run on this machine')
  try {
    const resp = await fetch(`${URL_BASE}/transcribe`, {
      method: 'POST',
      redirect: 'error',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ audio: audio.toString('base64'), hotwords: NAMES.join(', '), beamSize: 5 }),
      signal: AbortSignal.any([signal, AbortSignal.timeout(TIMEOUT_MS)]),
    })
    if (!resp.ok) return null
    const text = ((await resp.json()) as { text: string }).text.trim()
    return repeatsHotwords(text) ? '' : text
  } catch {
    return null
  }
}
