/**
 * AI 面板宿主（B10）：命令式 overlay，供 Reader/Composer 的注册动作把
 * 摘要卡/翻译卡/AI 菜单挂到页面上（不触碰 Reader.tsx / Composer.tsx）。
 *
 * 用法：openAiPanel({ title, locale, content: (close) => <SummaryCard … /> })
 * 打开即渲染，close 卸载并移除宿主节点；点遮罩或 Esc 也会关闭。
 */
import type { ReactNode } from 'react'
import { useEffect } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { X } from 'lucide-react'
import '../../styles/ai.css'

export interface AiPanelOptions {
  title: string
  locale: string
  content: (close: () => void) => ReactNode
}

/** Esc 关闭（面板内部使用）。 */
function EscapeCloser({ close }: { close: () => void }) {
  useEscapeClose(close)
  return null
}

export function openAiPanel(options: AiPanelOptions): () => void {
  if (typeof document === 'undefined') return () => undefined
  const host = document.createElement('div')
  host.className = 'ai-panel-host'
  host.dataset.test = 'ai-panel-host'
  document.body.appendChild(host)
  const root: Root = createRoot(host)

  const close = () => {
    root.unmount()
    host.remove()
  }

  const panel = (
    <div
      className="ai-overlay"
      role="presentation"
      onClick={(event) => {
        if (event.target === event.currentTarget) close()
      }}
    >
      <EscapeCloser close={close} />
      <div className="ai-panel" role="dialog" aria-label={options.title} data-test="ai-panel">
        <div className="ai-panel-head">
          <strong>{options.title}</strong>
          <button className="icon-btn" aria-label="close" data-test="ai-panel-close" onClick={close}>
            <X size={14} />
          </button>
        </div>
        <div className="ai-panel-body">{options.content(close)}</div>
      </div>
    </div>
  )

  root.render(panel)
  return close
}

/** Esc 关闭（挂在面板内任何组件都可用）。 */
export function useEscapeClose(close: () => void) {
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') close()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [close])
}
