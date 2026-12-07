/**
 * 邮件拖拽到侧栏文件夹的载荷约定。
 *
 * 自定义 MIME 里放 JSON；`text/plain` 放一个短标记，便于外部调试与兜底。
 * 同页面拖拽时同时保留内存副本：HTML5 DnD 在 `dragover` 阶段不允许读取
 * `dataTransfer.getData()`，落点高亮只能靠这份内存数据判断。
 */
export const MAIL_DND_MIME = 'application/x-dbx-mail-message'

export interface MailDragItem {
  /** 列表行的 latestId（消息 id） */
  id: number
  accountId: number
  /** 拖拽前所在文件夹，落点校验与同文件夹无操作判断用 */
  mailboxId: number
}

export interface MailDragPayload {
  items: MailDragItem[]
  /** 拖拽开始时所有勾选 id：移动后用于恢复其它账户/未移动行的勾选 */
  selectedIds: number[]
}

let active: MailDragPayload | null = null

export function setActiveMailDrag(payload: MailDragPayload): void {
  active = payload
}

export function peekMailDrag(): MailDragPayload | null {
  return active
}

export function clearMailDrag(): void {
  active = null
}

/**
 * 自定义拖拽浮层：默认拖拽图是整行，宽大且看不出多选。这里用一个离屏的
 * 小胶囊代替，内容由调用方按语言传入（如「移动 3 封」）。
 */
function setDragPreview(dataTransfer: DataTransfer, label: string): void {
  const ghost = document.createElement('div')
  ghost.className = 'mail-drag-ghost'
  ghost.textContent = label
  document.body.appendChild(ghost)
  dataTransfer.setDragImage(ghost, 18, 18)
  // dragstart 同步返回后浏览器才截取图像，下一帧再移除节点
  window.setTimeout(() => ghost.remove(), 0)
}

export function writeMailDrag(
  dataTransfer: DataTransfer,
  payload: MailDragPayload,
  label: string,
): void {
  setActiveMailDrag(payload)
  dataTransfer.setData(MAIL_DND_MIME, JSON.stringify(payload))
  dataTransfer.setData('text/plain', `mail:${payload.items.length}`)
  dataTransfer.effectAllowed = 'move'
  setDragPreview(dataTransfer, label)
}

const isId = (value: unknown): value is number =>
  typeof value === 'number' && Number.isInteger(value) && value > 0

/** 从 drop 事件读取载荷；拿不到自定义 MIME 时回退内存副本 */
export function readMailDrag(dataTransfer: DataTransfer): MailDragPayload | null {
  const raw =
    dataTransfer.getData(MAIL_DND_MIME) || dataTransfer.getData('text/plain') || ''
  if (raw.startsWith('{')) {
    try {
      const parsed = JSON.parse(raw) as Partial<MailDragPayload>
      if (!Array.isArray(parsed.items) || !Array.isArray(parsed.selectedIds)) return null
      const items = parsed.items.filter(
        (item): item is MailDragItem =>
          !!item && isId(item.id) && isId(item.accountId) && isId(item.mailboxId),
      )
      const selectedIds = parsed.selectedIds.filter(isId)
      return items.length ? { items, selectedIds } : null
    } catch {
      return null
    }
  }
  return active
}
