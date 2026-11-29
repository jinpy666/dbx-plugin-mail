/**
 * 联系人列表：搜索过滤 + 账户过滤 + 收藏/建议筛选 + 按首字母分组。
 * 行内展示收藏星、冲突/建议徽标；点击选中进入右侧详情。
 */
import { useMemo } from 'react'
import { Star } from 'lucide-react'
import { t } from '../../lib/i18n'
import type { ContactRecord } from '../../lib/rpc/contacts'
import { ContactAvatar } from './Avatar'

interface Props {
  locale: string
  items: ContactRecord[]
  selectedId: number | null
  onSelect: (record: ContactRecord) => void
  query: string
  loading: boolean
  error: string
}

/** 分组键：字母（大小写不敏感）或 # */
function groupKey(record: ContactRecord): string {
  const name = (record.name || record.email || '?').trim()
  const first = name.charAt(0).toUpperCase()
  return /[A-Z]/.test(first) ? first : '#'
}

export function ContactList({ locale, items, selectedId, onSelect, query, loading, error }: Props) {
  const groups = useMemo(() => {
    const map = new Map<string, ContactRecord[]>()
    for (const record of items) {
      const key = groupKey(record)
      const bucket = map.get(key)
      if (bucket) bucket.push(record)
      else map.set(key, [record])
    }
    // 字母序，# 永远在最后
    return [...map.entries()].sort(([a], [b]) => {
      if (a === '#') return 1
      if (b === '#') return -1
      return a.localeCompare(b)
    })
  }, [items])

  if (error) {
    return <div className="cnt-list-status">{error}</div>
  }
  if (loading && !items.length) {
    return <div className="cnt-list-status">{t(locale, 'contacts.loading')}</div>
  }
  if (!items.length) {
    return (
      <div className="cnt-list-status">
        {query.trim() ? t(locale, 'contacts.empty.search') : t(locale, 'contacts.empty')}
      </div>
    )
  }

  return (
    <div className="cnt-list" data-testid="contacts-list">
      {groups.map(([letter, records]) => (
        <div key={letter}>
          <div className="cnt-letter">{letter}</div>
          {records.map((record) => (
            <button
              key={record.id}
              type="button"
              className={`cnt-row${record.id === selectedId ? ' active' : ''}`}
              onClick={() => onSelect(record)}
            >
              <ContactAvatar
                id={record.id}
                name={record.name}
                email={record.email}
                photoHash={record.photoHash}
              />
              <span className="cnt-row-main">
                <span className="cnt-row-name">
                  {record.name || record.email}
                  {record.isFavorite && <Star size={12} className="cnt-badge favorite" fill="currentColor" />}
                </span>
                <span className="cnt-row-email">{record.email || record.phone}</span>
              </span>
              {!record.isManaged && (
                <span className="cnt-badge suggestion">{t(locale, 'contacts.import.markNew')}</span>
              )}
              {record.sync === 'conflict' && (
                <span className="cnt-badge conflict">{t(locale, 'contacts.sync.conflict')}</span>
              )}
            </button>
          ))}
        </div>
      ))}
    </div>
  )
}
