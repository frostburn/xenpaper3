<script setup lang="ts">
import { computed } from 'vue'
import { parse, type Diagnostic } from 'xenpaper-lang'
import { highlightXenpaper, type XenpaperHighlightToken } from '../../xenpaperSyntaxHighlight'

const props = defineProps<{
  source: string
  stableSource?: string
  syntaxTokens?: readonly XenpaperHighlightToken[]
  drumSamples?: readonly string[]
  diagnostics?: readonly Diagnostic[]
  playingRanges?: readonly { readonly start: number; readonly end: number }[]
}>()
const plainTokens = (source: string): XenpaperHighlightToken[] =>
  source ? [{ kind: 'unparsed', text: source, start: 0, end: source.length }] : []

const parsedSource = computed(() => props.stableSource ?? props.source)
const highlighted = computed(() => {
  const source = parsedSource.value
  if (props.syntaxTokens)
    return props.syntaxTokens.length ? props.syntaxTokens : plainTokens(source)
  try {
    return highlightXenpaper(parse(source, { drumSamples: props.drumSamples }))
  } catch {
    return plainTokens(source)
  }
})

const tokens = computed(() => {
  const stable = parsedSource.value
  if (stable === props.source) return highlighted.value

  let prefixLength = 0
  while (
    prefixLength < stable.length &&
    prefixLength < props.source.length &&
    stable[prefixLength] === props.source[prefixLength]
  )
    prefixLength++
  let suffixLength = 0
  while (
    suffixLength < stable.length - prefixLength &&
    suffixLength < props.source.length - prefixLength &&
    stable[stable.length - 1 - suffixLength] ===
      props.source[props.source.length - 1 - suffixLength]
  )
    suffixLength++

  const oldSuffixStart = stable.length - suffixLength
  const newSuffixStart = props.source.length - suffixLength
  const preserved = highlighted.value.flatMap((token) => {
    const fragments: XenpaperHighlightToken[] = []
    const prefixEnd = Math.min(token.end, prefixLength)
    if (token.start < prefixEnd)
      fragments.push({
        ...token,
        text: props.source.slice(token.start, prefixEnd),
        end: prefixEnd,
      })
    const suffixStart = Math.max(token.start, oldSuffixStart)
    if (suffixStart < token.end) {
      const start = newSuffixStart + suffixStart - oldSuffixStart
      const end = newSuffixStart + token.end - oldSuffixStart
      fragments.push({ ...token, text: props.source.slice(start, end), start, end })
    }
    return fragments
  })
  if (prefixLength < newSuffixStart)
    preserved.push({
      kind: 'unparsed',
      text: props.source.slice(prefixLength, newSuffixStart),
      start: prefixLength,
      end: newSuffixStart,
    })
  return preserved.sort((left, right) => left.start - right.start)
})

const diagnosticRanges = computed(() =>
  (props.diagnostics ?? [])
    .flatMap(({ severity, locations, message }) =>
      locations.map(({ start, end }) => ({
        start: start.offset,
        end: end.offset,
        severity,
        message,
      })),
    )
    .sort(
      (left, right) =>
        left.end - left.start - (right.end - right.start) ||
        Number(right.severity === 'error') - Number(left.severity === 'error'),
    ),
)

const tokenFragments = computed(() => {
  const playing = props.playingRanges ?? []
  const diagnostics = diagnosticRanges.value
  const boundaries = [...playing, ...diagnostics].flatMap(({ start, end }) => [start, end])
  return tokens.value.flatMap((token) => {
    const offsets = [
      ...new Set([
        token.start,
        ...boundaries.filter((offset) => offset > token.start && offset < token.end),
        token.end,
      ]),
    ].sort((left, right) => left - right)
    return offsets.slice(0, -1).map((start, index) => {
      const end = offsets[index + 1]!
      const covering = ({ start: from, end: to }: { start: number; end: number }) =>
        start >= from && end <= to
      const diagnostic = diagnostics.find(covering)
      return {
        ...token,
        kind: diagnostic?.severity ?? token.kind,
        message: diagnostic?.message,
        text: props.source.slice(start, end),
        start,
        end,
        playing: playing.some(covering),
      }
    })
  })
})
</script>

<template>
  <code class="xenpaper-source-highlight"
    ><span
      v-for="token in tokenFragments"
      :key="`${token.start}-${token.end}`"
      :class="[`syntax-${token.kind}`, { 'source-playing': token.playing }]"
      :data-highlight="token.kind"
      :title="token.message"
      :data-playing="token.playing || undefined"
      >{{ token.text }}</span
    ></code
  >
</template>

<style scoped src="../../assets/syntax-highlight.css"></style>
<style scoped>
.source-playing {
  color: var(--xenpaper-slate-950);
  background: var(--xenpaper-cyan);
  border-radius: 0.12em;
}
</style>
