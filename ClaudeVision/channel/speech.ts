/**
 * Writes down what the user said, with Whisper on this machine.
 *
 * Private conversations come through here too: the sound may not leave the house, is only ever
 * held in memory, and neither it nor the text is logged.
 */

const URL_BASE = process.env.VISIONCLAUDE_STT_URL ?? 'http://127.0.0.1:8863'
const TIMEOUT_MS = 10_000
export const MAX_AUDIO_BYTES = 8 * 1024 * 1024
const USUAL_NAMES = ['Claude', 'Spotify']

/** Names in `about`, which speech recognition would otherwise turn into ordinary words. */
export function names(about: string): string[] {
  return [...new Set([...about.matchAll(/(?<=[\p{L}\p{N},;:'’"“)]\s+["“(]?)\p{Lu}\p{Ll}+/gu)].map(m => m[0]))].slice(0, 30)
}

/** It leaves memory when idle; this brings it back before the first words are said. */
export function warmUpSpeech() {
  void fetch(`${URL_BASE}/health`).catch(() => {})
}

/** `about` is text with names the user is likely to say. Null when there is no transcription. */
export async function transcribe(audio: Buffer, about: string, signal: AbortSignal): Promise<string | null> {
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(new URL(URL_BASE).hostname)) throw new Error('speech recognition must run on this machine')
  try {
    const resp = await fetch(`${URL_BASE}/transcribe`, {
      method: 'POST',
      redirect: 'error',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ audio: audio.toString('base64'), hotwords: [...names(about), ...USUAL_NAMES].join(', '), beamSize: 5 }),
      signal: AbortSignal.any([signal, AbortSignal.timeout(TIMEOUT_MS)]),
    })
    if (!resp.ok) return null
    return ((await resp.json()) as { text: string }).text.trim()
  } catch {
    return null
  }
}
