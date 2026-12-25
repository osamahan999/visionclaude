// Offline check of the utterance filter: `bun filter-check.ts` runs parsing/fail-open tests with a
// fake API; `bun filter-check.ts --live` also classifies sample utterances with the real model
// (needs ANTHROPIC_API_KEY or VISIONCLAUDE_FILTER_API_KEY).
import { classify, type Turn } from './filter'

let failed = 0
function check(name: string, ok: boolean) { console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}`); if (!ok) failed++ }
const fake = (text: string, status = 200) => (async () => new Response(JSON.stringify({ content: [{ type: 'text', text }] }), { status })) as unknown as typeof fetch

let v = await classify('turn it up', [], { apiKey: 'x', fetchImpl: fake('{"label":"background_noise","confidence":0.95,"reason":"tv"}') })
check('confident noise drops', v.drop && v.label === 'background_noise')
v = await classify('hm', [], { apiKey: 'x', fetchImpl: fake('{"label":"background_noise","confidence":0.5}') })
check('low confidence passes', !v.drop)
v = await classify('la la', [], { apiKey: 'x', fetchImpl: fake('{"label":"singing_or_lyrics","confidence":0.99}') })
check('singing passes', !v.drop)
v = await classify('x', [], { apiKey: 'x', fetchImpl: fake('not json') })
check('bad output fails open', !v.drop && !!v.error)
v = await classify('x', [], { apiKey: 'x', fetchImpl: fake('{}', 500) })
check('http error fails open', !v.drop && !!v.error)
v = await classify('x', [], { apiKey: 'x', fetchImpl: (async () => { throw new Error('offline') }) as unknown as typeof fetch })
check('network error fails open', !v.drop && !!v.error)

if (process.argv.includes('--live')) {
  const history: Turn[] = [{ role: 'user', text: "what's the weather tomorrow" }, { role: 'assistant', text: 'Sunny, around 18 degrees.' }]
  const samples: [string, boolean][] = [
    ['and the day after?', false],
    ['play some Daft Punk', false],
    ["is this the real life, is this just fantasy, caught in a landslide", false],
    ['honey did you take the keys', true],
    ['Thank you.', true],
    ['...and in other news the senate voted today on', true],
    ['yes', false],
  ]
  for (const [text, shouldDrop] of samples) {
    const r = await classify(text, history)
    check(`live "${text}" -> ${r.label} ${r.confidence} ${r.ms}ms${r.error ? ' ' + r.error : ''}`, r.drop === shouldDrop)
  }
}
console.log(failed ? `${failed} failed` : 'all passed')
process.exit(failed ? 1 : 0)
