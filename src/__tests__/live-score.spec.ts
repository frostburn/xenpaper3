import { afterEach, describe, expect, it, vi } from 'vitest'
import { beat, createDefaultProject } from '../daw/project'
import { visibleMeasureBoundaries } from '../daw/timeline'
import { ScoreWorkerClient } from '../live-score-client'
import { createScoreCompiler, dawPreviewInput, type ScoreReply } from '../live-score'
import { createDefaultSnippet } from '../snippet'

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('live score compilation', () => {
  it('reuses unchanged clips and invalidates their results when inherited context changes', () => {
    const project = createDefaultProject()
    const lane = project.instrumentLanes[0]!
    lane.clips = [
      { id: 'first', start: beat(0), length: beat(4), source: 'C D' },
      { id: 'second', start: beat(4), length: beat(4), source: '0 1' },
    ]
    const compile = createScoreCompiler()
    const clips = () => {
      const reply = compile({ kind: 'daw', input: dawPreviewInput(project) })
      if (reply.kind !== 'daw') throw new Error('Expected compiled DAW clips.')
      return reply.result.lanes[lane.id]!.clips
    }

    const initial = clips()
    lane.clips[0]!.source = 'C D ('
    const edited = clips()
    expect(edited.first!.length).toBeUndefined()
    expect(edited.first!.diagnostics).toMatchObject([
      { code: 'XP_SYNTAX', locations: [{ start: { offset: 5 } }] },
    ])
    expect(edited.second).toBe(initial.second)
    project.globalTrack.source = '{19edo}'
    const retuned = clips()
    expect(retuned.second).not.toBe(initial.second)
    expect(retuned.second!.notes[1]!.cents).toBeCloseTo(1200 / 19)
  })

  it('limits live expansion and accepts the Collatz bassline with implicit call grouping', () => {
    const compile = createScoreCompiler()
    const snippet = createDefaultSnippet()
    snippet.source = 'while(true) {}'
    const exceeded = compile({ kind: 'snippet', snippet })
    expect(exceeded).toMatchObject({
      kind: 'snippet',
      result: { diagnostics: [{ code: 'XP_EXPANSION_LIMIT' }] },
    })

    snippet.source = `let i <- 7/1
let bassline <- [i rd 2]
while (i @ne 1/1) {
  i <- 3*i + 1
  while (@not (i mod 2)) {
    i <- i / 2
  }
  bassline <- flat(bassline i rd 2)
}
asSequence(bassline)`
    const reply = compile({ kind: 'snippet', snippet })
    if (reply.kind !== 'snippet') throw new Error('Expected a compiled snippet.')
    expect(reply.result.diagnostics).toEqual([])
    expect(reply.result.duration).toBe('6')
    expect(reply.result.pianoRoll?.notes).toHaveLength(6)
    expect(reply.result.playback?.lanes[0]?.notes).toHaveLength(6)
  })

  it('terminates superseded workers and times out a worker that does not respond', () => {
    vi.useFakeTimers()
    const workers: MockWorker[] = []
    class MockWorker {
      onmessage?: (event: { data: ScoreReply }) => void
      postMessage = vi.fn<() => void>()
      terminate = vi.fn<() => void>()
      constructor() {
        workers.push(this)
      }
    }
    vi.stubGlobal('Worker', MockWorker)
    const client = new ScoreWorkerClient()
    const task = { kind: 'snippet', snippet: createDefaultSnippet() } as const
    const first = vi.fn<(reply: ScoreReply) => void>()
    const second = vi.fn<(reply: ScoreReply) => void>()

    client.run(task, first)
    client.run(task, second)
    expect(first).toHaveBeenCalledExactlyOnceWith({ kind: 'cancelled' })
    expect(workers[0]!.terminate).toHaveBeenCalledOnce()
    workers[0]!.onmessage?.({ data: { kind: 'error', message: 'Old result' } })
    expect(second).not.toHaveBeenCalled()

    vi.advanceTimersByTime(3_000)
    expect(workers[1]!.terminate).toHaveBeenCalledOnce()
    expect(second).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ kind: 'error', timedOut: true }),
    )
    client.dispose()
  })

  it('projects meter boundaries near the viewport even in a very long arrangement', () => {
    const meter = [
      { id: 'normal', beat: beat(0), numerator: 4, denominator: 4 },
      { id: 'later', beat: beat(1_000_001), numerator: 3, denominator: 4 },
    ]
    expect(visibleMeasureBoundaries(meter, 999_998, 1_000_009, 64)).toEqual([
      1_000_000, 1_000_001, 1_000_004, 1_000_007,
    ])
  })
})
