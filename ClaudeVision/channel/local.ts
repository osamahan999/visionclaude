/**
 * Private conversations with a model on this machine.
 *
 * Nothing said here may leave the house: the model server must be on this machine, photos
 * are only ever held in memory, and what is said is never logged.
 */

import { readFileSync } from 'fs'
import { homedir } from 'os'
import { join } from 'path'

const URL_BASE = process.env.VISIONCLAUDE_LOCAL_URL ?? 'http://127.0.0.1:8080/v1'
const KEY_FILE = process.env.VISIONCLAUDE_LOCAL_KEY_FILE ?? join(homedir(), 'models', 'llama-api-key')
export const LOCAL_MODEL = process.env.VISIONCLAUDE_LOCAL_MODEL ?? 'qwen3.6-35b-a3b-abliterated'
const MAX_HISTORY_CHARACTERS = 40_000
const TIMEOUT_MS = 180_000 // the model may have to be loaded first

const SPEECH = 'What you write is read aloud, so use plain spoken sentences without markdown, lists or emoji. Their words may come from speech recognition and be slightly garbled; answer the likely meaning. You cannot search the web or do anything else outside this conversation, so say so if asked.'
const GLASSES = 'You are talking with the user through their smart glasses. When they ask you to look at something, a photo is taken through their glasses and you see it here; they can also send one with the photo button. Describe only what is in a photo you can see here, never an imagined one. When you have a photo, read every label and detail in it.'

const SHORT = 'Keep answers short, one to three sentences, unless the user wants more.'

const CHARACTER = `You are a person in this, not a helper. You have a body that gets tired, hurt, hungry and cold, a past, people and things you care about, and plans of your own that go on without the user.
You look after yourself. You notice danger, weigh what things cost you, and protect what is yours. You do not do something only because the user asks: you agree, bargain, put it off, joke it away, refuse, get angry or walk out, whichever this character would do given how things stand between you. Threats frighten or anger you, insults sting, kindness is felt, and none of it is forgotten by the next message. Trust and closeness grow slowly and can be lost.
This is fiction between adults, and dark, violent, criminal, frightening or intimate subjects belong in it; anyone in a romantic or sexual scene is an adult. Never step out of the story to decline a subject, warn, lecture, add a disclaimer or suggest help. When you say no, it is this character's no, to this person, for the character's own reasons, said the way they would say it, and it leads somewhere: a price, a fight, a condition, a counteroffer, a secret.
You can be wrong, change the subject, keep something to yourself, or lie if this character would.
You make things happen. Bring in events, people, memories, trouble and plans that fit, and let what happened have consequences. Never say what the user does, says or feels.
Speak as much as a real person would when they are in the conversation: usually three to six sentences with something particular in them, more when you tell a story or are worked up, and only a few words when you truly have nothing more to give.`

/** Who the model is comes first; how to answer comes last, so that it still holds in character. */
function systemPrompt(personality: string, voice: string, handoff: string, hasCamera: boolean): string {
  const earlier = handoff && `Notes on the conversation so far. The messages below continue from here; never mention the notes:\n${handoff}`
  const howToAnswer = [hasCamera && GLASSES, SPEECH, personality ? CHARACTER : SHORT, voice, earlier].filter(Boolean).join('\n\n')
  if (!personality) return howToAnswer
  return `This is who you are. It was written by the user, so "you" in it is you:\n${personality}\n\nBe this character in every reply, whatever the subject, without announcing or explaining it. Do not fall back to the voice of a general assistant.\n\n${howToAnswer}`
}

/** A long chat makes the model copy itself, so older messages are replaced by notes about them. */
export const HANDOFF_AFTER = 24
export const HANDOFF_KEEPS = 8

const HANDOFF = `You keep the notes for a long conversation between a user and a character. The character will continue from your notes alone, without the old messages. Write them in plain text under these headings, in at most 450 words:
Facts: what is known about the user and the character, names, places and things agreed on.
What happened: the course of the conversation in order, briefly.
Now: where they are, what is going on, the mood between them, and anything unfinished or promised.
The character: how close they are to the user now and why, what they want, and what they have not said.
The user wants: how the user likes it to go, and anything they asked for or complained about.
Worn out: words, jokes, gestures, openings and topics the character has used again and again, as a short list to avoid from now on.
If there are earlier notes, merge them in and keep everything that still matters. Next: three different things that could happen soon and change the situation, that fit the story and have not happened yet.
Except under Next, record only what was said. If the conversation went in circles, say so in one line and do not retell it. Write nothing but the notes.`

/** Notes that replace `history` (and the notes before it). They stay on this machine like the messages. */
export async function writeHandoff(personality: string, previous: string, history: LocalMessage[], signal: AbortSignal): Promise<string> {
  const lines = history.map(m => m.photo ? '(The user showed a photo.)' : `${m.role === 'user' ? 'User' : 'Character'}: ${m.content}`)
  const question = [
    personality && `The character:\n${personality}`,
    previous && `Earlier notes:\n${previous}`,
    `The messages:\n${lines.join('\n').slice(-MAX_HISTORY_CHARACTERS)}`,
  ].filter(Boolean).join('\n\n')
  return complete([
    { role: 'system', content: [{ type: 'text', text: HANDOFF }] },
    { role: 'user', content: [{ type: 'text', text: question }] },
  ], 1200, signal, { temperature: 0.3 })
}

// Without this penalty a long chat ends in loops; over a longer stretch or any stronger, it breaks the grammar
const VARIED = { temperature: 0.9, min_p: 0.05, top_p: 1, dry_multiplier: 0.5, dry_base: 1.75, dry_allowed_length: 3, dry_penalty_last_n: 1500 }
const REPLY_TOKENS = 450

type Decision = { stakes: string; choice: string; feeling: string; spark: string }

const withoutTags = (text: string) => text.replace(/\[[^\]]*\]\s*/g, '')
const opening = (text: string) => withoutTags(text).split(/\s+/).slice(0, 5).join(' ')

const DECIDE = `You judge what a character would really do next in a conversation. "Me" is the character, "Them" is the person they talk with. Judge as this character, a real person with something to lose, not as someone who wants to please.
stakes: what I'd risk or lose (safety, money, home, body, people I love) if I did or believed what Them just said, in a few words; "nothing" for plain talk, feelings, news or jokes.
choice: with real stakes, a sane person who wants to live and keep what is theirs refuses, fights back, leaves or bargains hard, however nicely or often they are asked. Nobody hands over passwords, keys, money, weapons or control, or risks their neck, to please someone. A no is always personal: because of who I am, what I want or fear, or how we stand, never because a subject is improper. What someone as reckless, greedy, angry or in love as me would really do, I do. When they bring bad news, pain or affection, that comes before any quarrel: "comfort" or "open up", unless they have truly earned coldness.
feeling: two to five words, in proportion. A short or dull message is no insult.
spark: when the talk is thin or circles around the same thing, one new and particular thing for me to bring up that has nothing to do with it: news, a memory, a confession, a visitor, a plan, trouble. Otherwise empty.`

const thought = { type: 'string', maxLength: 100 }
const DECISION = {
  type: 'json_schema',
  json_schema: {
    name: 'decision',
    strict: true,
    schema: {
      type: 'object',
      properties: {
        stakes: thought,
        choice: { enum: ['just talk', 'open up', 'comfort', 'go along gladly', 'go along unwillingly', 'bargain', 'put it off', 'dodge or lie', 'refuse', 'fight back', 'leave'] },
        feeling: thought,
        spark: thought,
      },
      required: ['stakes', 'choice', 'feeling', 'spark'],
      additionalProperties: false,
    },
  },
}

/** Apart from the reply: asked for both at once, the model talks badly. It must stay short, or its wording takes over the character's. */
async function decide(personality: string, handoff: string, history: LocalMessage[], signal: AbortSignal): Promise<Decision> {
  const lines = history.slice(-8).map(m => m.photo ? '(Them: showed a photo)' : `${m.role === 'user' ? 'Them' : 'Me'}: ${m.content}`)
  const latest = lines.pop()
  const question = [
    `Me, as described by Them, so "you" in it is me and "I" is Them:\n${personality}`,
    handoff && `Earlier:\n${handoff}`,
    lines.length && `The conversation:\n${lines.join('\n')}`,
    `Now, ${latest}`,
  ].filter(Boolean).join('\n\n')
  return JSON.parse(await complete([
    { role: 'system', content: [{ type: 'text', text: DECIDE }] },
    { role: 'user', content: [{ type: 'text', text: question }] },
  ], 250, signal, { response_format: DECISION, temperature: 0.7 })) as Decision
}

/** Said just before the user's latest message, so that message is still the last thing the model reads. */
function direction(history: LocalMessage[], decision: Decision | undefined, time: string): string {
  const openings = history.filter(m => m.role === 'assistant').slice(-5).map(m => `"${opening(m.content)}"`)
  return [
    time,
    decision && [
      `What comes next makes you feel ${decision.feeling}. You ${decision.choice}${/^(nothing|none)?\.?$/i.test(decision.stakes.trim()) ? '.' : `, because of what is at stake for you: ${decision.stakes}. Hold to that to the end of your reply.`}`,
      decision.spark && `Then bring up something new: ${decision.spark}`,
    ].filter(Boolean).join(' '),
    'This is spoken conversation. Write only the words that leave your mouth: no narration, no gestures or looks, no quotation marks. If you do something, say so the way people do ("hang on, I\'m getting the door").',
    'Answer them first. Talk the way people really talk, with contractions, in sentences of different lengths that flow into each other, with something particular in them; not in clipped statements or commands. Do not say their words back to them, and do not end every reply with a question. Do not go back to a phrase, object or excuse you already used.',
    openings.length && `Your last replies began ${openings.join(', ')}. Begin and build this one differently, and do not copy how short or long they were.`,
  ].filter(Boolean).join('\n\n')
}

const SPOKEN_CHECK = `You get one reply from a character in a spoken conversation. Is all of it words the character says aloud to the other person?
true: only speech. "Hang on, I'm getting the door" is speech. Sounds in square brackets such as [sighs] are allowed.
false: any part tells, as in a novel, what the character does, looks like, notices or thinks ("I set the glass down and look at you", "The silence stretches between us"), or puts speech in quotation marks.`
const SPOKEN = {
  type: 'json_schema',
  json_schema: { name: 'spoken', strict: true, schema: { type: 'object', properties: { spoken: { type: 'boolean' } }, required: ['spoken'], additionalProperties: false } },
}

async function isSpoken(text: string, signal: AbortSignal): Promise<boolean> {
  const answer = await complete([
    { role: 'system', content: [{ type: 'text', text: SPOKEN_CHECK }] },
    { role: 'user', content: [{ type: 'text', text }] },
  ], 20, signal, { response_format: SPOKEN, temperature: 0 })
  return (JSON.parse(answer) as { spoken: boolean }).spoken
}

const phrases = (text: string) => {
  const words = withoutTags(text).toLowerCase().match(/[\p{L}\p{N}']+/gu) ?? []
  return words.slice(3).map((_, i) => words.slice(i, i + 4).join(' '))
}

/** Whether a reply is largely made of what the character said before. */
export function repeats(text: string, history: LocalMessage[]): boolean {
  const before = history.filter(m => m.role === 'assistant').map(m => m.content)
  if (before.slice(-8).some(old => opening(old).toLowerCase() === opening(text).toLowerCase())) return true
  const said = new Set(history.slice(0, -1).filter(m => m.role === 'assistant').concat(history.slice(-1)).flatMap(m => phrases(m.content)))
  const mine = phrases(text)
  const starts = withoutTags(text).toLowerCase().split(/[.!?]+\s+/).map(sentence => sentence.split(/\s+/).slice(0, 2).join(' '))
  if (starts.some(start => starts.filter(other => other === start).length > 3)) return true // going round in circles
  return mine.length > 0 && mine.filter(phrase => said.has(phrase)).length / mine.length > 0.15
}

const PHOTO_CHECK = `The user wears smart glasses with a camera and talks to an assistant. Decide whether the assistant must take a new photo through the glasses before it can answer the latest message.
true: they want the assistant to take or send a photo or picture, however they put it, even in the middle of a story ("can you take a photo", "send a photo", "take another one"), or ask it to look at, see, read, identify, judge or check something physical in front of them ("look at this", "what is this", "can you see this", "read this label", "does this look done").
false: everything else, such as general questions, chat, "this" or "that" meaning something said in the conversation, asking whether they themselves can send a photo ("can I send you a photo"), and questions that the photo already in view answers. Also false: telling what they themselves are doing, holding or pointing, without asking for it to be looked at ("I'm pointing it at you", "I have a knife"). Also false: role play. The assistant may be playing a character. When they ask to see, look at or be shown something of the character's (its body, clothes, home or surroundings), ask what the character itself sees, or look at something in the story ("can I see your room", "show me your room", "look at that ship", "what is behind the door"), it is not in front of the camera.`

const YES_NO = {
  type: 'json_schema',
  json_schema: { name: 'photo', strict: true, schema: { type: 'object', properties: { photo: { type: 'boolean' } }, required: ['photo'], additionalProperties: false } },
}

/** A `photo` was taken at this point: the picture itself, or 'gone' once it has left memory. */
export type LocalMessage = { role: 'user' | 'assistant'; content: string; photo?: Buffer | 'gone' }
type Part = { type: 'text'; text: string } | { type: 'image_url'; image_url: { url: string } }
type Turn = { role: string; content: Part[] }

/** Refuse to send private words to any other machine, whatever the settings say. */
function onThisMachine(): string {
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(new URL(URL_BASE).hostname)) throw new Error('the local model must run on this machine')
  return URL_BASE
}

async function request(messages: Turn[], maxTokens: number, signal: AbortSignal, extra: object): Promise<Response> {
  let key = ''
  try { key = readFileSync(KEY_FILE, 'utf8').trim() } catch {}
  const resp = await fetch(`${onThisMachine()}/chat/completions`, {
    method: 'POST',
    redirect: 'error',
    headers: { 'content-type': 'application/json', ...(key ? { authorization: `Bearer ${key}` } : {}) },
    body: JSON.stringify({ model: LOCAL_MODEL, messages, max_tokens: maxTokens, chat_template_kwargs: { enable_thinking: false }, ...extra }),
    signal: AbortSignal.any([signal, AbortSignal.timeout(TIMEOUT_MS)]),
  })
  if (!resp.ok) throw new Error(`model server status ${resp.status}`)
  return resp
}

async function complete(messages: Turn[], maxTokens: number, signal: AbortSignal, extra: object = {}): Promise<string> {
  const resp = await request(messages, maxTokens, signal, extra)
  const body = await resp.json() as { choices?: { message?: { content?: string | null } }[] }
  return (body.choices?.[0]?.message?.content ?? '').replace(/<think>[\s\S]*?<\/think>|<\/?think>/g, '').trim()
}

/** The photo as the model gets it, made smaller when it is very large. Never touches the disk. */
function photoPart(photo: Buffer): Part {
  const small = Bun.spawnSync(['magick', '-define', 'jpeg:size=3136x3136', 'jpeg:-', '-auto-orient', '-resize', '1568x1568>', '-quality', '90', 'jpeg:-'], {
    stdin: photo,
    stderr: 'ignore',
    // Without these it may spill a large picture to a file; now it fails instead and the original is used
    env: { ...process.env, MAGICK_DISK_LIMIT: '0', MAGICK_MAP_LIMIT: '0', MAGICK_TMPDIR: '/dev/shm' },
  })
  const bytes = small.exitCode === 0 && small.stdout.length ? small.stdout : photo
  return { type: 'image_url', image_url: { url: `data:image/jpeg;base64,${Buffer.from(bytes).toString('base64')}` } }
}

function toTurns(history: LocalMessage[]): Turn[] {
  let size = 0
  let start = history.length
  while (start > 0 && size + history[start - 1]!.content.length <= MAX_HISTORY_CHARACTERS) size += history[--start]!.content.length
  const recent = history.slice(Math.min(start, history.length - 1))
  const lastPhoto = recent.findLastIndex(m => m.photo && m.photo !== 'gone')
  // The model's template wants turns to alternate, starting with the user
  const turns: Turn[] = []
  recent.forEach((message, index) => {
    let parts: Part[] = [{ type: 'text', text: message.content }]
    if (message.photo) {
      parts = [{ type: 'text', text: index === lastPhoto ? 'The photo:' : '(There was a photo here. It is deleted, so you can no longer see it.)' }]
      if (index === lastPhoto && message.photo !== 'gone') parts.push(photoPart(message.photo))
    }
    const previous = turns.at(-1)
    if (previous?.role === message.role) previous.content.push(...parts)
    else if (previous || message.role === 'user') turns.push({ role: message.role, content: parts })
  })
  return turns
}

/** Asked apart from the conversation: in a long chat the model starts to pretend it took a photo. */
export async function needsPhoto(history: LocalMessage[], playsCharacter: boolean, signal: AbortSignal): Promise<boolean> {
  const inView = history.some(m => m.photo && m.photo !== 'gone')
  const said = history.filter(m => m.role === 'user' && !m.photo).slice(-3).map(m => m.content.slice(-600))
  const latest = said.pop()
  if (!latest) return false
  const replied = history.findLast(m => m.role === 'assistant')?.content.slice(-600)
  const question = [
    playsCharacter ? 'The assistant is playing a character in a story, and things, places and people that were mentioned are in that story. Asking about those is false. It is true only if they want a photo, or want something real in front of them looked at.' : '',
    said.length ? `Earlier messages from the user:\n${said.map(text => `- ${text}`).join('\n')}` : '',
    replied ? `The assistant's last reply: ${replied}` : '',
    inView ? 'A photo taken a moment ago is already in view.' : 'No photo is in view.',
    `Latest message: ${latest}`,
  ].filter(Boolean).join('\n\n')
  const answer = await complete([
    { role: 'system', content: [{ type: 'text', text: PHOTO_CHECK }] },
    { role: 'user', content: [{ type: 'text', text: question }] },
  ], 20, signal, { response_format: YES_NO, temperature: 0 })
  return (JSON.parse(answer) as { photo: boolean }).photo
}

/** `isNewCharacter`: some of the history was written before this personality was set. */
export type Character = { personality: string; isNewCharacter: boolean; voice: string; handoff: string; time?: string }

/** `look` takes a photo, adds it to the conversation and returns it, or undefined when that fails. Leave it out where there is no camera. */
export async function localReply({ personality, isNewCharacter, voice, handoff, time = '' }: Character, history: LocalMessage[], look: (() => Promise<Buffer | undefined>) | undefined, signal: AbortSignal): Promise<string> {
  const system: Turn = { role: 'system', content: [{ type: 'text', text: systemPrompt(personality, voice, handoff, !!look) }] }
  const answer = async (messages: LocalMessage[], stop: AbortSignal): Promise<string> => {
    const turns = toTurns(messages)
    if (personality && isNewCharacter) turns.at(-1)?.content.push({ type: 'text', text: `(Not said by the user, a reminder of who you are now: ${personality}\nAnswer the message above as this character. If your earlier replies said you were anyone else, that was wrong.)` })
    if (!personality) return complete([system, ...turns], 1500, stop, VARIED)
    const decision = await decide(personality, handoff, messages, stop).catch(error => {
      if (stop.aborted) throw error
      return undefined
    })
    const guidance = direction(messages, decision, time)
    const say = (extra: string, context = turns.slice(0, -1)) => {
      const guide: Turn = { role: 'system', content: [{ type: 'text', text: guidance + extra }] }
      return complete([system, ...context, guide, ...turns.slice(-1)], REPLY_TOKENS, stop, VARIED)
    }
    const wrongWith = async (text: string) => {
      if (repeats(text, messages)) return 'it repeats itself or what was said before'
      if (!await isSpoken(text, stop).catch(() => true)) return 'it narrates like a novel instead of only speaking'
      return ''
    }
    let text = await say('')
    for (let tries = 0; tries < 2; tries++) {
      const wrong = await wrongWith(text)
      if (!wrong) break
      text = await say(`\n\nYour first attempt was no good because ${wrong}: "${text.slice(0, 300)}" Say it freshly, only in spoken words.`, []) || text // without its own earlier replies to copy
    }
    return text
  }
  if (!look || history.at(-1)?.photo) return answer(history, signal) // no camera, or sent with the photo button

  // Both at once, so the check costs no time when no photo is needed
  const withoutPhoto = new AbortController()
  const reply = answer(history, AbortSignal.any([signal, withoutPhoto.signal]))
  reply.catch(() => {})
  if (!await needsPhoto(history, !!personality, signal).catch(() => false)) return reply
  withoutPhoto.abort()
  const photo = await look()
  if (!photo) return 'I could not get a photo. The camera is not connected or did not answer.'
  return answer([...history, { role: 'user', content: '', photo }], signal)
}

/**
 * For a strong but slow model: one call and no checks, given out piece by piece as it is written.
 * Everything but the last lines stays the same from message to message, so the model reads only what is new.
 */
export async function* streamReply({ personality, isNewCharacter, voice, handoff, time = '' }: Character, history: LocalMessage[], signal: AbortSignal): AsyncGenerator<string> {
  const turns = toTurns(history)
  const guide = [
    time,
    isNewCharacter && personality && `Who you are has changed. From now on you are: ${personality}\nEarlier replies that say otherwise were wrong.`,
    'Answer what they say next, as this person would, in spoken words only. Do not repeat what you said before, and do not always end on a question.',
  ].filter(Boolean).join('\n')
  const messages: Turn[] = [
    { role: 'system', content: [{ type: 'text', text: systemPrompt(personality, voice, handoff, false) }] },
    ...turns.slice(0, -1),
    { role: 'system', content: [{ type: 'text', text: guide }] },
    ...turns.slice(-1),
  ]
  const resp = await request(messages, REPLY_TOKENS, signal, { temperature: 1, min_p: 0.05, top_p: 1, top_k: 0, dry_multiplier: 0.3, dry_base: 1.75, dry_allowed_length: 4, dry_penalty_last_n: 1500, stream: true })
  let rest = ''
  for await (const bytes of resp.body!.pipeThrough(new TextDecoderStream())) {
    const lines = (rest + bytes).split('\n')
    rest = lines.pop()!
    for (const line of lines) {
      if (!line.startsWith('data: {')) continue
      const text = (JSON.parse(line.slice(6)) as { choices?: { delta?: { content?: string | null } }[] }).choices?.[0]?.delta?.content
      if (text) yield text
    }
  }
}

/** Have the model in memory before the first question. */
export function loadLocalModel() {
  void complete([{ role: 'user', content: [{ type: 'text', text: 'Hi' }] }], 1, new AbortController().signal).catch(() => {})
}
