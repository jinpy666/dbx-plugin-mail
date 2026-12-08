import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { ChevronRight } from 'lucide-react'
import '../../styles/context-menu.css'

export interface ContextMenuProps {
  x: number
  y: number
  onClose: () => void
  testId?: string
  children: ReactNode
}

/**
 * 通用视口自适应右键菜单（支持 Esc 关闭、窗口失焦关闭、边缘防溢出定位）。
 */
export function ContextMenu({ x, y, onClose, testId, children }: ContextMenuProps) {
  const menuRef = useRef<HTMLDivElement | null>(null)
  const [pos, setPos] = useState<{ left: number; top: number; flipSubmenu: boolean }>({
    left: x,
    top: y,
    flipSubmenu: false,
  })

  useLayoutEffect(() => {
    const el = menuRef.current
    if (!el) return
    const rect = el.getBoundingClientRect()
    const vw = window.innerWidth
    const vh = window.innerHeight
    const pad = 8
    const left = Math.max(pad, Math.min(x, vw - rect.width - pad))
    const top = Math.max(pad, Math.min(y, vh - rect.height - pad))
    const flipSubmenu = left + rect.width + 210 > vw
    setPos({ left, top, flipSubmenu })
  }, [x, y])

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.stopPropagation()
        onClose()
      }
    }
    const onDismiss = () => onClose()
    window.addEventListener('keydown', onKeyDown, true)
    window.addEventListener('blur', onDismiss)
    window.addEventListener('resize', onDismiss)
    return () => {
      window.removeEventListener('keydown', onKeyDown, true)
      window.removeEventListener('blur', onDismiss)
      window.removeEventListener('resize', onDismiss)
    }
  }, [onClose])

  const node = (
    <>
      <div
        className="context-scrim"
        onClick={onClose}
        onContextMenu={(event) => {
          event.preventDefault()
          onClose()
        }}
      />
      <div
        ref={menuRef}
        role="menu"
        data-testid={testId ?? 'context-menu'}
        className={`menu context-menu ctx-menu ${pos.flipSubmenu ? 'flip-sub' : ''}`}
        style={{ left: pos.left, top: pos.top }}
        onClick={(event) => event.stopPropagation()}
      >
        {children}
      </div>
    </>
  )

  return typeof document !== 'undefined' ? createPortal(node, document.body) : node
}

/** 右键菜单子菜单项（悬停或点击展开二级菜单） */
export function ContextSubmenu({
  icon,
  label,
  badge,
  disabled,
  children,
}: {
  icon: ReactNode
  label: string
  badge?: string
  disabled?: boolean
  children: ReactNode
}) {
  const [open, setOpen] = useState(false)

  if (disabled) {
    return (
      <button type="button" className="ctx-item" disabled>
        {icon}
        <span className="grow">{label}</span>
        <ChevronRight size={13} className="ctx-chevron" />
      </button>
    )
  }

  return (
    <div
      className={`ctx-submenu-wrap ${open ? 'open' : ''}`}
      onMouseEnter={() => setOpen(true)}
      onMouseLeave={() => setOpen(false)}
    >
      <button
        type="button"
        className="ctx-item"
        onClick={(event) => {
          event.stopPropagation()
          setOpen((v) => !v)
        }}
      >
        {icon}
        <span className="grow">{label}</span>
        {badge && <span className="ctx-hint">{badge}</span>}
        <ChevronRight size={13} className="ctx-chevron" />
      </button>
      {open && <div className="menu ctx-submenu">{children}</div>}
    </div>
  )
}
