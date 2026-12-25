// Utterance filter: a small, fast model decides whether what the glasses heard was meant for
// the assistant. It runs alongside the main session and never delays a reply; a confident
// "not for you" verdict only cancels a reply that is still queued or being spoken.
// Fails open: no key, a timeout, an error or low confidence all mean "let it through".

export type Label = 'addressed_to_assistant' | 'singing_or_lyrics' | 'talking_to_someone_else_or_self' | 'background_noise'
export type Verdict = { label: Label; confidence: number; drop: boolean; reason: string; ms: number; error?: string }

export const FILTER_ENABLED = !['off', '0', 'false'].includes((process.env.VISIONCLAUDE_FILTER ?? 'on').toLowerCase())
export const FILTER_MODEL = process.env.VISIONCLAUDE_FILTER_MODEL ?? 'claude-haiku-5-5'
export const FILTER_THRESHOLD = Number(process.env.VISIONCLAUDE_FILTER_THRESHOLD ?? 0.8)
export const FILTER_TIMEOUT_MS = Number(process.env.VISIONCLAUDE_FILTER_TIMEOUT_MS ?? 4000)
const DROP_LABELS: Label[] = ['talking_to_someone_else_or_self', 'background_noise']
const LABELS: Label[] = ['addressed_to_assistant', 'singing_or_lyrics', ...DROP_LABELS]

const PROMPT = `You filter speech-recognition transcripts captured by smart glasses that run a voice assistant. The microphone is always open, so it also hears the wearer talking to other people, muttering to themselves, TV, music and background chatter.

Decide which label fits the LATEST utterance:
- addressed_to_assistant: a request, question or remark meant for the assistant, including follow-ups to the recent conversation, short replies like "yes", "no", "stop", "thanks", and commands without a wake word.
- singing_or_lyrics: the wearer singing or reciting song lyrics (the assistant uses these to identify and play music).
- talking_to_someone_else_or_self: clearly directed at another person present or on the phone, or thinking out loud that needs no answer.
- background_noise: garbled fragments, ASR hallucinations ("Thank you.", "you"), TV/radio/other people's speech.

When in doubt, choose addressed_to_assistant and give low confidence to anything else. Answer with JSON only: {"label": "...", "confidence": 0.0-1.0, "reason": "short"}`

export type Turn = { role: 'user' | 'assistant'; text: string }

export async function classify(utterance: string, history: Turn[], opts: { apiKey?: string; fetchImpl?: typeof fetch } = {}): Promise<Verdict> {
  const started = Date.now()
  const pass = (error: string): Verdict => ({ label: 'addressed_to_assistant', confidence: 0, drop: false, reason: 'fail open', ms: Date.now() - started, error })
  const apiKey = opts.apiKey ?? process.env.VISIONCLAUDE_FILTER_API_KEY ?? process.env.ANTHROPIC_API_KEY
  if (!apiKey) return pass('no API key')
  const context = history.slice(-6).map(t => `${t.role === 'user' ? 'Wearer' : 'Assistant'}: ${t.text.slice(0, 300)}`).join('\n') || '(none)'
  try {
    const resp = await (opts.fetchImpl ?? fetch)('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: { 'x-api-key': apiKey, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
      body: JSON.stringify({
        model: FILTER_MODEL,
        max_tokens: 100,
        system: PROMPT,
        messages: [
          { role: 'user', content: `Recent conversation:\n${context}\n\nLatest utterance:\n${utterance}` }
        ],
      }),
      signal: AbortSignal.timeout(FILTER_TIMEOUT_MS),
    })
    if (!resp.ok) return pass(`status ${resp.status}: ${(await resp.text()).slice(0, 200)}`)
    const body: any = await resp.json()
    const raw: string = body.content?.find((b: any) => b.type === 'text')?.text ?? ''
    const parsed = JSON.parse(raw.slice(raw.indexOf('{'), raw.lastIndexOf('}') + 1))
    const label = LABELS.includes(parsed.label) ? parsed.label as Label : undefined
    if (!label) return pass(`unknown label ${parsed.label}`)
    const confidence = Math.max(0, Math.min(1, Number(parsed.confidence) || 0))
    return { label, confidence, reason: String(parsed.reason ?? ''), drop: DROP_LABELS.includes(label) && confidence >= FILTER_THRESHOLD, ms: Date.now() - started }
  } catch (e) {
    return pass(String(e))
  }
}
