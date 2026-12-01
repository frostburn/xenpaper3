import { createScoreCompiler, type ScoreReply, type ScoreTask } from './live-score'

/** One request at a time. Terminating a busy worker also interrupts synchronous evaluation. */
export class ScoreWorkerClient {
  private worker?: Worker
  private compiler?: ReturnType<typeof createScoreCompiler>
  private pending?: { timeout: ReturnType<typeof setTimeout>; receive: (reply: ScoreReply) => void }

  run(task: ScoreTask, receive: (reply: ScoreReply) => void) {
    this.cancel()
    if (typeof Worker === 'undefined') {
      this.compiler ??= createScoreCompiler()
      receive(this.compiler(task))
      return
    }

    try {
      const worker = (this.worker ??= new Worker(
        new URL('./live-score-worker.ts', import.meta.url),
        {
          type: 'module',
        },
      ))
      const finish = (reply: ScoreReply, terminate = false) => {
        if (this.worker !== worker || !this.pending) return
        const { timeout, receive } = this.pending
        this.pending = undefined
        clearTimeout(timeout)
        if (terminate) this.terminate()
        receive(reply)
      }
      worker.onmessage = ({ data }: MessageEvent<ScoreReply>) => finish(data)
      worker.onerror = (error) => {
        error.preventDefault()
        finish({ kind: 'error', message: 'Score evaluation worker failed.' }, true)
      }
      worker.onmessageerror = () =>
        finish({ kind: 'error', message: 'Cannot read the evaluated score.' }, true)
      const full = task.kind === 'playback' || (task.kind === 'snippet' && task.full)
      const timeout = setTimeout(
        () =>
          finish(
            { kind: 'error', message: 'Score evaluation took too long.', timedOut: true },
            true,
          ),
        full ? 8_000 : 3_000,
      )
      this.pending = { timeout, receive }
      worker.postMessage(task)
    } catch (error) {
      const pending = this.pending
      this.pending = undefined
      clearTimeout(pending?.timeout)
      this.terminate()
      receive({ kind: 'error', message: error instanceof Error ? error.message : String(error) })
    }
  }

  cancel() {
    const pending = this.pending
    if (!pending) return
    this.pending = undefined
    clearTimeout(pending.timeout)
    this.terminate()
    pending.receive({ kind: 'cancelled' })
  }

  dispose() {
    this.cancel()
    this.terminate()
    this.compiler = undefined
  }

  private terminate() {
    this.worker?.terminate()
    this.worker = undefined
  }
}
