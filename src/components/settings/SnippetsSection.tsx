/**
 * 设置 → 账户：全局「模板」管理区（core snippets，不分账户）。
 *
 * 列表按使用次数排序（与 core 排序一致），支持新增/编辑（名称、快捷输入、
 * 主题、正文）与删除。legacy 引擎没有对应接口时整块隐藏。
 */
import { useEffect, useState } from 'react'
import { ChevronRight, Loader2, Pencil, Plus, Trash2 } from 'lucide-react'
import { toast } from 'sonner'
import { t } from '../../lib/i18n'
import { snippetDelete, snippetList, snippetSave } from '../../lib/rpc/identity'
import type { Snippet } from '../../lib/rpc/identity'
import { useUI } from '../../stores/ui'
import '../../styles/identity.css'

const errText = (error: unknown) => (error instanceof Error ? error.message : String(error))

interface SnippetDraft {
  id: number
  name: string
  shortcut: string
  subject: string
  body: string
}

const emptyDraft: SnippetDraft = { id: 0, name: '', shortcut: '', subject: '', body: '' }

export function SnippetsSection() {
  const locale = useUI((state) => state.locale)
  const [open, setOpen] = useState(false)
  const [available, setAvailable] = useState<boolean | null>(null)
  const [items, setItems] = useState<Snippet[]>([])
  const [draft, setDraft] = useState<SnippetDraft | null>(null)
  const [busy, setBusy] = useState(false)

  const reload = async () => {
    const result = await snippetList()
    setItems(result.items)
  }

  useEffect(() => {
    if (!open || available !== null) return
    let alive = true
    reload()
      .then(() => alive && setAvailable(true))
      .catch(() => {
        if (alive) setAvailable(false)
      })
    return () => {
      alive = false
    }
  }, [open, available])

  const run = async (action: () => Promise<unknown>) => {
    setBusy(true)
    try {
      await action()
      await reload()
    } catch (error) {
      toast.error(errText(error))
    } finally {
      setBusy(false)
    }
  }

  const submit = () => {
    if (!draft) return
    if (!draft.name.trim()) {
      toast.error(t(locale, 'snippet.nameRequired'))
      return
    }
    void run(async () => {
      await snippetSave({
        id: draft.id || undefined,
        name: draft.name.trim(),
        body: draft.body,
        shortcut: draft.shortcut.trim() || undefined,
        subject: draft.subject.trim() || undefined,
      })
      setDraft(null)
    })
  }

  return (
    <div className="acct-sync idn-section" data-role="snippet-section">
      <button
        className="acct-sync-head"
        data-role="snippet-section-head"
        onClick={() => {
          setOpen(!open)
        }}
      >
        <ChevronRight size={13} className={open ? 'rot' : ''} />
        <span>{t(locale, 'snippet.section')}</span>
        {busy && <Loader2 size={11} className="spin" />}
      </button>
      {open && available !== false && (
        <div className="acct-sync-body">
          <div className="hint" style={{ marginBottom: 6 }}>
            {t(locale, 'snippet.sectionHint')}
          </div>
          {available === null ? (
            <div className="hint">{t(locale, 'identity.loading')}</div>
          ) : (
            <div className="idn-list">
              {items.map((snippet) => (
                <div className="idn-row" key={snippet.id} data-role="snippet-row">
                  <div className="idn-main">
                    <div className="idn-addr" data-role="snippet-name-label">
                      {snippet.name}
                      {snippet.shortcut && <span className="idn-badge muted">{snippet.shortcut}</span>}
                    </div>
                    <div className="idn-sub">
                      {snippet.subject ? `${t(locale, 'composer.subject')}: ${snippet.subject} · ` : ''}
                      {t(locale, 'snippet.usedCount', { count: snippet.usageCount })}
                    </div>
                    <div className="idn-sub snippet-body">{snippet.bodyText}</div>
                  </div>
                  <button
                    className="icon-btn"
                    title={t(locale, 'action.edit')}
                    data-role="snippet-edit"
                    onClick={() =>
                      setDraft({
                        id: snippet.id,
                        name: snippet.name,
                        shortcut: snippet.shortcut ?? '',
                        subject: snippet.subject ?? '',
                        body: snippet.bodyText,
                      })
                    }
                  >
                    <Pencil size={14} />
                  </button>
                  <button
                    className="icon-btn"
                    title={t(locale, 'action.delete')}
                    style={{ color: 'var(--red)' }}
                    disabled={busy}
                    onClick={() => void run(() => snippetDelete(snippet.id))}
                    data-role="snippet-delete"
                  >
                    <Trash2 size={14} />
                  </button>
                </div>
              ))}
              {items.length === 0 && <div className="hint">{t(locale, 'snippet.empty')}</div>}
            </div>
          )}

          {draft ? (
            <div className="idn-form" data-role="snippet-form">
              <label className="idn-field">
                <span>{t(locale, 'snippet.name')}</span>
                <input
                  className="input"
                  data-role="snippet-name"
                  value={draft.name}
                  onChange={(event) => setDraft({ ...draft, name: event.target.value })}
                />
              </label>
              <label className="idn-field">
                <span>{t(locale, 'snippet.shortcut')}</span>
                <input
                  className="input"
                  data-role="snippet-shortcut"
                  value={draft.shortcut}
                  onChange={(event) => setDraft({ ...draft, shortcut: event.target.value })}
                  placeholder=";hi"
                />
              </label>
              <label className="idn-field">
                <span>{t(locale, 'snippet.subject')}</span>
                <input
                  className="input"
                  data-role="snippet-subject"
                  value={draft.subject}
                  onChange={(event) => setDraft({ ...draft, subject: event.target.value })}
                />
              </label>
              <label className="idn-field">
                <span>{t(locale, 'snippet.body')}</span>
                <textarea
                  className="input"
                  rows={5}
                  data-role="snippet-body"
                  value={draft.body}
                  onChange={(event) => setDraft({ ...draft, body: event.target.value })}
                />
              </label>
              <div className="idn-form-actions">
                <button className="btn btn-primary" data-role="snippet-save" disabled={busy} onClick={submit}>
                  {t(locale, 'action.save')}
                </button>
                <button className="btn" onClick={() => setDraft(null)}>
                  {t(locale, 'action.cancel')}
                </button>
              </div>
            </div>
          ) : (
            available === true && (
              <button className="btn" style={{ marginTop: 8 }} data-role="snippet-add" onClick={() => setDraft({ ...emptyDraft })}>
                <Plus size={13} /> {t(locale, 'snippet.add')}
              </button>
            )
          )}
        </div>
      )}
    </div>
  )
}
