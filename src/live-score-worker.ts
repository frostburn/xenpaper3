import { createScoreCompiler, type ScoreTask } from './live-score'

const compile = createScoreCompiler()
self.onmessage = ({ data }: MessageEvent<ScoreTask>) => self.postMessage(compile(data))
