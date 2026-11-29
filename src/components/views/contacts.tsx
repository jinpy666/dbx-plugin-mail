/**
 * 联系人工作区（B9）：左侧字母分组列表（搜索/账户过滤/收藏/建议筛选）+
 * 右侧详情卡；顶部工具行给导入向导、导出、连接管理与新建联系人。
 * 头像/详情/编辑/合并见 components/contacts/*。
 */
import { useCallback, useEffect, useMemo, useState } from 'react'
import { Cloud, FileDown, FileUp, Loader2, RefreshCw, Star, UserPlus } from 'lucide-react'
import { toast } from 'sonner'
import { t } from '../../lib/i18n'
import { useUI, pickDirectory } from '../../stores/ui'
import { useMail } from '../../stores/mail'
import {
  contactClearSuggestions,
  contactExport,
  contactList,
  type ContactRecord,
} from '../../lib/rpc/contacts'
import { ContactDetail } from '../contacts/ContactDetail'
import { ContactList } from '../contacts/ContactList'
import { ImportWizard } from '../contacts/ImportWizard'
import { ConnectionsPanel } from '../contacts/ConnectionsPanel'
import '../../styles/contacts.css'

export function ContactsView() {
  const locale = useUI((state) => state.locale)
  const accounts = useMail((state) => state.accounts)

  const [items, setItems] = useState<ContactRecord[]>([])
  const [total, setTotal] = useState(0)
  const [suggestionCount, setSuggestionCount] = useState(0)
  const [query, setQuery] = useState('')
  const [debouncedQuery, setDebouncedQuery] = useState('')
  const [accountId, setAccountId] = useState(0)
  const [favoritesOnly, setFavoritesOnly] = useState(false)
  const [suggestionsOnly, setSuggestionsOnly] = useState(false)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [selected, setSelected] = useState<ContactRecord | null>(null)
  const [creating, setCreating] = useState(false)
  const [showImport, setShowImport] = useState(false)
  const [showConnections, setShowConnections] = useState(false)
  const [exporting, setExporting] = useState(false)

  // 搜索防抖
  useEffect(() => {
    const timer = window.setTimeout(() => setDebouncedQuery(query), 250)
    return () => window.clearTimeout(timer)
  }, [query])

  const reload = useCallback(async () => {
    setLoading(true)
    setError('')
    try {
      const result = await contactList({
        query: debouncedQuery,
        accountId: accountId > 0 ? accountId : undefined,
        favoritesOnly,
        suggestionsOnly,
        limit: 100,
      })
      setItems(result.items)
      setTotal(result.total)
      setSuggestionCount(result.suggestionCount)
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught))
    } finally {
      setLoading(false)
    }
  }, [debouncedQuery, accountId, favoritesOnly, suggestionsOnly])

  useEffect(() => {
    void reload()
  }, [reload])

  const onChanged = useCallback(
    (record: ContactRecord | null) => {
      setCreating(false)
      if (record) {
        setSelected(record)
      }
      void reload()
    },
    [reload],
  )

  const runExport = async () => {
    const dir = await pickDirectory('', t(locale, 'contacts.export.title'))
    if (!dir) return
    setExporting(true)
    try {
      const result = await contactExport(dir)
      toast.success(t(locale, 'contacts.toast.exported', { count: result.count, path: result.path }))
    } catch (caught) {
      if (String(caught).includes('没有可导出的联系人')) {
        toast.info(t(locale, 'contacts.export.empty'))
      } else {
        toast.error(caught instanceof Error ? caught.message : String(caught))
      }
    } finally {
      setExporting(false)
    }
  }

  const clearSuggestions = async () => {
    try {
      const result = await contactClearSuggestions()
      toast.success(t(locale, 'contacts.clearSuggestions.done', { removed: result.removed }))
      setSelected(null)
      await reload()
    } catch (caught) {
      toast.error(caught instanceof Error ? caught.message : String(caught))
    }
  }

  const toolbar = useMemo(
    () => (
      <div className="cnt-toolbar">
        <span className="cnt-title">{t(locale, 'contacts.title')}</span>
        <button
          type="button"
          className="icon-btn"
          title={t(locale, 'action.refresh')}
          onClick={() => void reload()}
        >
          <RefreshCw size={15} />
        </button>
        <button
          type="button"
          className="icon-btn"
          title={t(locale, 'contacts.import.title')}
          data-testid="contacts-open-import"
          onClick={() => setShowImport(true)}
        >
          <FileUp size={15} />
        </button>
        <button
          type="button"
          className="icon-btn"
          title={t(locale, 'contacts.export.title')}
          disabled={exporting}
          data-testid="contacts-export"
          onClick={() => void runExport()}
        >
          {exporting ? <Loader2 size={15} className="cnt-spin" /> : <FileDown size={15} />}
        </button>
        <button
          type="button"
          className="icon-btn"
          title={t(locale, 'contacts.connections.title')}
          data-testid="contacts-open-connections"
          onClick={() => setShowConnections(true)}
        >
          <Cloud size={15} />
        </button>
        <button
          type="button"
          className="btn btn-primary btn-sm"
          data-testid="contacts-new"
          onClick={() => {
            setSelected(null)
            setCreating(true)
          }}
        >
          <UserPlus size={14} />
          {t(locale, 'contacts.new')}
        </button>
      </div>
    ),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [locale, reload, exporting],
  )

  return (
    <div className="cnt-root" data-testid="contacts-view">
      <div className="cnt-list-pane">
        {toolbar}
        <div className="cnt-search">
          <input
            value={query}
            placeholder={t(locale, 'contacts.search.placeholder')}
            data-testid="contacts-search"
            onChange={(event) => setQuery(event.target.value)}
          />
        </div>
        <div className="cnt-filters">
          <select
            value={accountId}
            data-testid="contacts-account-filter"
            onChange={(event) => setAccountId(Number(event.target.value))}
          >
            <option value={0}>{t(locale, 'contacts.filter.allAccounts')}</option>
            {accounts.map((account) => (
              <option key={account.id} value={account.id}>
                {account.email}
              </option>
            ))}
          </select>
          <button
            type="button"
            className={`cnt-filter-chip${favoritesOnly ? ' on' : ''}`}
            data-testid="contacts-favorites-filter"
            onClick={() => setFavoritesOnly((value) => !value)}
          >
            <Star size={11} style={{ verticalAlign: '-1px', marginRight: 3 }} fill={favoritesOnly ? 'currentColor' : 'none'} />
            {t(locale, 'contacts.favorites')}
          </button>
          <button
            type="button"
            className={`cnt-filter-chip${suggestionsOnly ? ' on' : ''}`}
            data-testid="contacts-suggestions-filter"
            onClick={() => setSuggestionsOnly((value) => !value)}
          >
            {t(locale, 'contacts.suggestionsOnly')}
          </button>
        </div>
        {suggestionCount > 0 && !suggestionsOnly && (
          <div className="cnt-list-status" data-testid="contacts-suggestion-hint">
            {t(locale, 'contacts.suggestionHint', { count: suggestionCount })}
            <button type="button" className="btn btn-ghost btn-sm" style={{ marginLeft: 8 }} onClick={() => void clearSuggestions()}>
              {t(locale, 'contacts.clearSuggestions')}
            </button>
          </div>
        )}
        <div className="cnt-list-status">{t(locale, 'contacts.count', { total })}</div>
        <ContactList
          locale={locale}
          items={items}
          selectedId={selected?.id ?? null}
          onSelect={setSelected}
          query={debouncedQuery}
          loading={loading}
          error={error}
        />
      </div>
      <div className="cnt-detail-pane">
        <ContactDetail
          locale={locale}
          record={selected}
          creating={creating}
          onChanged={onChanged}
        />
      </div>
      {showImport && (
        <ImportWizard
          locale={locale}
          accounts={accounts.map((account) => ({ id: account.id, email: account.email }))}
          onClose={() => setShowImport(false)}
          onImported={() => void reload()}
        />
      )}
      {showConnections && (
        <ConnectionsPanel
          locale={locale}
          accounts={accounts.map((account) => ({ id: account.id, email: account.email }))}
          onClose={() => setShowConnections(false)}
        />
      )}
    </div>
  )
}
