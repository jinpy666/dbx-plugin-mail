/**
 * 顶层视图注册表（B0 并发脚手架）
 *
 * 后续批次（日历/联系人/文件/AI…）在此注册顶层视图组件，不直接改 App：
 *   DOMAIN_VIEWS.calendar = CalendarView
 * 当前注册表为空：App 在 view === 'mail' 时渲染 MailWorkspace（原邮件工作区），
 * 其余视图只会落到下面的占位卡片；view 现在没有任何 UI 入口可切换，
 * 因此注册表为空时整体零 DOM 差异。
 */
import type { FC } from 'react'
import type { ViewKind } from '../../stores/ui'

/** 顶层视图注册表：key 为视图类型，值为接管整个工作区的组件 */
import { CalendarView } from './calendar'
import { ContactsView } from './contacts'
import { FilesView } from './files'

/** B8/B9 填充日历与联系人视图；B11 填充 files。 */
export const DOMAIN_VIEWS: Partial<Record<ViewKind, FC>> = {
  calendar: CalendarView,
  contacts: ContactsView,
  files: FilesView,
}

/** 顶层视图出口：已注册视图渲染注册组件，否则渲染简单占位卡片 */
export function DomainView({ view }: { view: ViewKind }) {
  const Registered = DOMAIN_VIEWS[view]
  if (Registered) return <Registered />

  // 占位卡片：仅 view !== 'mail' 时可达；后续批次注册后即被替换
  return (
    <div
      style={{
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        minHeight: '100vh',
        color: 'var(--ink-dim)',
      }}
    >
      <div style={{ display: 'grid', justifyItems: 'center', gap: 8, fontSize: 15 }}>
        <span style={{ color: 'var(--ink)', fontWeight: 600 }}>{view}</span>
        <span style={{ fontSize: 13 }}>Not implemented yet</span>
      </div>
    </div>
  )
}
