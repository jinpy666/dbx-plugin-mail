/**
 * 只读 CodeMirror 6 文本/代码预览组件（参考 ssh/frontend/src/components/TextPreview.vue）：
 * 按文件名自动匹配语法高亮语言，配色跟随明暗主题。
 */
import { useEffect, useRef } from 'react'
import { basicSetup } from 'codemirror'
import { EditorState, type Extension } from '@codemirror/state'
import { EditorView } from '@codemirror/view'
import { HighlightStyle, LanguageDescription, syntaxHighlighting } from '@codemirror/language'
import { languages } from '@codemirror/language-data'
import { tags } from '@lezer/highlight'
import {
  mailCodeMirrorThemeSpec,
  mailSyntaxHighlight,
  type EditorColorScheme,
} from '../../lib/editorTheme'

export interface CodeMirrorPreviewProps {
  text: string
  fileName: string
  theme: EditorColorScheme
}

export function CodeMirrorPreview({ text, fileName, theme }: CodeMirrorPreviewProps) {
  const hostRef = useRef<HTMLDivElement | null>(null)
  const viewRef = useRef<EditorView | null>(null)

  useEffect(() => {
    let alive = true
    const host = hostRef.current
    if (!host) return

    const mount = async () => {
      const langDesc = LanguageDescription.matchFilename(languages, fileName)
      const support = langDesc ? await langDesc.load().catch(() => undefined) : undefined
      if (!alive || !hostRef.current) return

      const extensions: Extension[] = [
        basicSetup,
        mailSyntaxHighlight(theme, {
          HighlightStyle,
          syntaxHighlighting,
          tags: tags as unknown as Record<string, unknown>,
        }) as Extension,
        EditorState.readOnly.of(true),
        EditorView.editable.of(false),
        EditorView.lineWrapping,
        EditorView.theme(mailCodeMirrorThemeSpec(theme), { dark: theme === 'dark' }),
        ...(support ? [support] : []),
      ]

      viewRef.current?.destroy()
      viewRef.current = new EditorView({
        parent: hostRef.current,
        state: EditorState.create({ doc: text, extensions }),
      })
    }

    void mount()
    return () => {
      alive = false
      viewRef.current?.destroy()
      viewRef.current = null
    }
  }, [fileName, theme])

  // 同文件文本变更时就地更新文档，不重建编辑器实例
  useEffect(() => {
    const view = viewRef.current
    if (!view) return
    if (view.state.doc.toString() === text) return
    view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: text } })
  }, [text])

  return <div ref={hostRef} className="preview-cm-host" data-test="preview-codemirror" />
}
