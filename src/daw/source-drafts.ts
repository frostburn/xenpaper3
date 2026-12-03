import { inject, provide, shallowRef, watch, type InjectionKey, type Ref } from 'vue'

const reportDraftKey: InjectionKey<(editor: symbol, dirty: boolean) => void> = Symbol()

export const provideSourceDrafts = () => {
  const editors = new Set<symbol>()
  const dirty = shallowRef(false)
  provide(reportDraftKey, (editor, pending) => {
    if (pending) editors.add(editor)
    else editors.delete(editor)
    dirty.value = editors.size > 0
  })
  return dirty
}

export const reportSourceDraft = (committed: Ref<boolean>) => {
  const report = inject(reportDraftKey, undefined)
  if (!report) return
  const editor = Symbol()
  watch(committed, (value) => report(editor, !value), { flush: 'sync' })
  return () => report(editor, false)
}
