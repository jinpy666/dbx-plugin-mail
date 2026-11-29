/**
 * 联系人详情卡：头像/姓名/多邮箱/多电话/组织/备注 + 收藏、编辑、删除、
 * 建议提升与冲突合并入口。编辑为内联表单；删除为两步确认。
 */
import { useEffect, useState } from 'react'
import { Loader2, Pencil, Star, Trash2 } from 'lucide-react'
import { toast } from 'sonner'
import { t } from '../../lib/i18n'
import {
  contactDelete,
  contactResolve,
  contactSave,
  type ContactRecord,
  type ContactValue,
  type ContactSync,
} from '../../lib/rpc/contacts'
import { ContactAvatar } from './Avatar'

interface Props {
  locale: string
  record: ContactRecord | null
  /** 「新建联系人」请求中：进入空白编辑表单 */
  creating: boolean
  /** 保存/删除/合并/取消新建后通知视图刷新（null = 关闭详情） */
  onChanged: (record: ContactRecord | null) => void
}

interface Draft {
  id: number
  revision: number
  name: string
  email: string
  phone: string
  company: string
  jobTitle: string
  website: string
  birthday: string
  postalAddress: string
  notes: string
  tags: string
  isFavorite: boolean
  emails: ContactValue[]
  phones: ContactValue[]
  sync: ContactSync
  accountIds: number[]
  isManaged: boolean
  photoHash: string | null
  readOnly: boolean
}

function toDraft(record: ContactRecord): Draft {
  return {
    id: record.id,
    revision: record.revision,
    name: record.name,
    email: record.email,
    phone: record.phone,
    company: record.company,
    jobTitle: record.jobTitle,
    website: record.website,
    birthday: record.birthday,
    postalAddress: record.postalAddress,
    notes: record.notes,
    tags: record.tags,
    isFavorite: record.isFavorite,
    emails: record.emails.map((value) => ({ ...value })),
    phones: record.phones.map((value) => ({ ...value })),
    sync: record.sync,
    accountIds: [...record.accountIds],
    isManaged: record.isManaged,
    photoHash: record.photoHash,
    readOnly: record.readOnly,
  }
}

function emptyDraft(): Draft {
  return {
    id: 0,
    revision: 0,
    name: '',
    email: '',
    phone: '',
    company: '',
    jobTitle: '',
    website: '',
    birthday: '',
    postalAddress: '',
    notes: '',
    tags: '',
    isFavorite: false,
    emails: [],
    phones: [],
    sync: 'local',
    accountIds: [],
    isManaged: true,
    photoHash: null,
    readOnly: false,
  }
}

function syncLabel(locale: string, sync: ContactSync): string {
  const key = sync.startsWith('failed:') ? 'contacts.sync.failed' : `contacts.sync.${sync.split(':')[0]}`
  return t(locale, key)
}

export function ContactDetail({ locale, record, creating, onChanged }: Props) {
  const [draft, setDraft] = useState<Draft | null>(null)
  const [saving, setSaving] = useState(false)
  const [confirmingDelete, setConfirmingDelete] = useState(false)
  const [resolving, setResolving] = useState(false)

  useEffect(() => {
    setDraft(creating ? emptyDraft() : null)
    setConfirmingDelete(false)
  }, [record?.id, creating])

  const editing = draft !== null

  if (!record && !editing) {
    return <div className="cnt-empty-detail">{t(locale, 'contacts.detail.empty')}</div>
  }
  const shown = draft ?? (record ? toDraft(record) : emptyDraft())

  const patch = (changes: Partial<Draft>) => setDraft({ ...shown, ...changes })

  const patchValue = (
    field: 'emails' | 'phones',
    index: number,
    changes: Partial<ContactValue>,
  ) => {
    const list = shown[field].map((value, at) => (at === index ? { ...value, ...changes } : value))
    patch({ [field]: list } as Partial<Draft>)
  }

  const addValue = (field: 'emails' | 'phones') => {
    patch({
      [field]: [
        ...shown[field],
        { key: '', value: '', label: '', preference: 100 },
      ],
    } as Partial<Draft>)
  }

  const removeValue = (field: 'emails' | 'phones', index: number) => {
    patch({ [field]: shown[field].filter((_, at) => at !== index) } as Partial<Draft>)
  }

  const startEdit = () => {
    if (record) setDraft(toDraft(record))
  }

  const save = async () => {
    if (!draft) return
    setSaving(true)
    try {
      const result = await contactSave({
        id: draft.id,
        revision: draft.revision,
        name: draft.name,
        email: draft.email,
        phone: draft.phone,
        company: draft.company,
        jobTitle: draft.jobTitle,
        website: draft.website,
        birthday: draft.birthday,
        postalAddress: draft.postalAddress,
        notes: draft.notes,
        tags: draft.tags,
        isFavorite: draft.isFavorite,
        emails: draft.emails,
        phones: draft.phones,
        accountIds: draft.accountIds,
        isManaged: draft.id <= 0 ? true : draft.isManaged,
        sync: draft.sync,
        photoHash: draft.photoHash,
      })
      toast.success(t(locale, 'contacts.toast.saved'))
      setDraft(null)
      onChanged(result.contact)
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error))
    } finally {
      setSaving(false)
    }
  }

  const toggleFavorite = async () => {
    if (!record) return
    try {
      const result = await contactSave({ ...record, isFavorite: !record.isFavorite })
      onChanged(result.contact)
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error))
    }
  }

  const remove = async () => {
    if (!record) return
    try {
      await contactDelete(record.id, record.revision)
      toast.success(t(locale, 'contacts.toast.deleted'))
      setConfirmingDelete(false)
      onChanged(null)
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error))
    }
  }

  const resolve = async (strategy: 'keepLocal' | 'keepServer') => {
    if (!record) return
    setResolving(true)
    try {
      const result = await contactResolve(record.id, strategy, record.revision)
      toast.success(t(locale, 'contacts.conflict.resolved'))
      onChanged(result.contact)
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error))
    } finally {
      setResolving(false)
    }
  }

  const promote = async () => {
    if (!record) return
    try {
      const result = await contactSave({
        ...record,
        id: 0,
        revision: 0,
        isManaged: true,
        accountIds: record.accountIds.length ? record.accountIds : [],
      })
      toast.success(t(locale, 'contacts.toast.saved'))
      onChanged(result.contact)
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error))
    }
  }

  if (editing) {
    return (
      <div className="cnt-detail" data-testid="contacts-editor">        <div className="cnt-detail-head">
          <ContactAvatar
            id={shown.id}
            name={shown.name}
            email={shown.email}
            photoHash={shown.photoHash}
            large={true}
          />
          <div>
            <div className="cnt-detail-name">{shown.id > 0 ? t(locale, 'contacts.edit') : t(locale, 'contacts.new')}</div>
          </div>
        </div>
        <div className="cnt-form">
          <div className="cnt-form-row">
            <label htmlFor="cnt-form-name">{t(locale, 'contacts.form.name')}</label>
            <input
              id="cnt-form-name"
              value={shown.name}
              onChange={(event) => patch({ name: event.target.value })}
            />
            <span />
          </div>
          {shown.emails.map((value, index) => (
            <div className="cnt-form-row" key={value.key || `new-email-${index}`}>
              <label>{index === 0 ? t(locale, 'contacts.form.email') : t(locale, 'contacts.form.label')}</label>
              <input
                data-testid="cnt-form-email"
                value={value.value}
                onChange={(event) => patchValue('emails', index, { value: event.target.value })}
              />
              <button type="button" className="btn btn-ghost btn-sm" onClick={() => removeValue('emails', index)}>
                {t(locale, 'action.remove')}
              </button>
            </div>
          ))}
          <div className="cnt-form-row">
            <label />
            <button type="button" className="btn btn-ghost btn-sm" onClick={() => addValue('emails')}>
              + {t(locale, 'contacts.form.addEmail')}
            </button>
            <span />
          </div>
          {shown.phones.map((value, index) => (
            <div className="cnt-form-row" key={value.key || `new-phone-${index}`}>
              <label>{index === 0 ? t(locale, 'contacts.form.phone') : t(locale, 'contacts.form.label')}</label>
              <input
                data-testid="cnt-form-phone"
                value={value.value}
                onChange={(event) => patchValue('phones', index, { value: event.target.value })}
              />
              <button type="button" className="btn btn-ghost btn-sm" onClick={() => removeValue('phones', index)}>
                {t(locale, 'action.remove')}
              </button>
            </div>
          ))}
          <div className="cnt-form-row">
            <label />
            <button type="button" className="btn btn-ghost btn-sm" onClick={() => addValue('phones')}>
              + {t(locale, 'contacts.form.addPhone')}
            </button>
            <span />
          </div>
          <div className="cnt-form-row">
            <label>{t(locale, 'contacts.company')}</label>
            <input value={shown.company} onChange={(event) => patch({ company: event.target.value })} />
            <span />
          </div>
          <div className="cnt-form-row">
            <label>{t(locale, 'contacts.jobTitle')}</label>
            <input value={shown.jobTitle} onChange={(event) => patch({ jobTitle: event.target.value })} />
            <span />
          </div>
          <div className="cnt-form-row">
            <label>{t(locale, 'contacts.website')}</label>
            <input value={shown.website} onChange={(event) => patch({ website: event.target.value })} />
            <span />
          </div>
          <div className="cnt-form-row">
            <label>{t(locale, 'contacts.birthday')}</label>
            <input value={shown.birthday} onChange={(event) => patch({ birthday: event.target.value })} />
            <span />
          </div>
          <div className="cnt-form-row">
            <label>{t(locale, 'contacts.address')}</label>
            <input value={shown.postalAddress} onChange={(event) => patch({ postalAddress: event.target.value })} />
            <span />
          </div>
          <div className="cnt-form-row">
            <label>{t(locale, 'contacts.tags')}</label>
            <input value={shown.tags} onChange={(event) => patch({ tags: event.target.value })} />
            <span />
          </div>
          <label className="cnt-form-row" style={{ gridTemplateColumns: '96px 1fr' }}>
            <span className="cnt-field-label">{t(locale, 'contacts.notes')}</span>
            <textarea value={shown.notes} onChange={(event) => patch({ notes: event.target.value })} />
          </label>
          <div className="cnt-form-actions">
            <button
              type="button"
              className="btn btn-ghost"
              onClick={() => {
                setDraft(null)
                if (creating) onChanged(null)
              }}
            >
              {t(locale, 'action.cancel')}
            </button>
            <button
              type="button"
              className="btn btn-primary"
              data-testid="cnt-form-save"
              disabled={saving || (!shown.name.trim() && !shown.email.trim())}
              onClick={() => void save()}
            >
              {saving && <Loader2 size={14} className="cnt-spin" />}
              {t(locale, 'action.save')}
            </button>
          </div>
        </div>
      </div>
    )
  }

  // 详情渲染：record 必在（编辑分支已提前返回）
  if (!record) {
    return <div className="cnt-empty-detail">{t(locale, 'contacts.detail.empty')}</div>
  }

  const conflicted = record.sync === 'conflict'

  return (
    <div className="cnt-detail" data-testid="contacts-detail">
      {conflicted && (
        <div className="cnt-banner" data-testid="contacts-conflict-banner">
          <span>{t(locale, 'contacts.conflict.banner')}</span>
          <span className="cnt-banner-actions">
            <button
              type="button"
              className="btn btn-sm"
              disabled={resolving}
              onClick={() => void resolve('keepLocal')}
            >
              {t(locale, 'contacts.conflict.keepLocal')}
            </button>
            <button
              type="button"
              className="btn btn-sm"
              disabled={resolving}
              onClick={() => void resolve('keepServer')}
            >
              {t(locale, 'contacts.conflict.keepServer')}
            </button>
          </span>
        </div>
      )}
      <div className="cnt-detail-head">
        <ContactAvatar
          id={record.id}
          name={record.name}
          email={record.email}
          photoHash={record.photoHash}
          large={true}
        />
        <div style={{ minWidth: 0 }}>
          <div className="cnt-detail-name">
            <span style={{ overflow: 'hidden', textOverflow: 'ellipsis' }}>
              {record.name || record.email}
            </span>
            <button
              type="button"
              className="icon-btn"
              title={record.isFavorite ? t(locale, 'contacts.favorite.on') : t(locale, 'contacts.favorite.off')}
              onClick={() => void toggleFavorite()}
            >
              <Star size={16} fill={record.isFavorite ? 'currentColor' : 'none'} />
            </button>
          </div>
          <div className="cnt-detail-sub">
            {record.company && record.jobTitle
              ? `${record.company} · ${record.jobTitle}`
              : record.company || record.jobTitle}
          </div>
          <div className="cnt-detail-sub" style={{ display: 'flex', gap: 6, marginTop: 6, alignItems: 'center', flexWrap: 'wrap' }}>
            <span className={`cnt-sync-chip${conflicted ? ' conflict' : record.sync === 'pending' ? ' pending' : ''}`}>
              {syncLabel(locale, record.sync)}
            </span>
            {!record.isManaged && (
              <span className="cnt-badge suggestion">{t(locale, 'contacts.import.markNew')}</span>
            )}
            {record.source && <span>{t(locale, 'contacts.source')}: {record.source}</span>}
            {record.interactions > 0 && (
              <span>{t(locale, 'contacts.interactions', { count: record.interactions })}</span>
            )}
          </div>
        </div>
      </div>
      <div className="cnt-detail-actions">
        {!record.isManaged && (
          <button type="button" className="btn btn-primary btn-sm" data-testid="cnt-promote" onClick={() => void promote()}>
            {t(locale, 'contacts.promote')}
          </button>
        )}
        <button type="button" className="btn btn-ghost btn-sm" data-testid="cnt-edit" disabled={record.readOnly} onClick={startEdit}>
          <Pencil size={14} />
          {t(locale, 'contacts.edit')}
        </button>
        {confirmingDelete ? (
          <>
            <button type="button" className="btn btn-danger btn-sm" data-testid="cnt-delete-confirm" onClick={() => void remove()}>
              {t(locale, 'contacts.confirmDelete', { name: record.name || record.email })}
            </button>
            <button type="button" className="btn btn-ghost btn-sm" onClick={() => setConfirmingDelete(false)}>
              {t(locale, 'action.cancel')}
            </button>
          </>
        ) : (
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            data-testid="cnt-delete"
            disabled={record.readOnly}
            onClick={() => setConfirmingDelete(true)}
          >
            <Trash2 size={14} />
            {t(locale, 'contacts.delete')}
          </button>
        )}
      </div>
      <div className="cnt-fields">
        {record.emails.map((value) => (
          <div className="cnt-field" key={value.key || value.value}>
            <span className="cnt-field-label">{value.label || t(locale, 'contacts.emails')}</span>
            <span className="cnt-field-value">
              {value.value}
              {value.preference === 1 && <span className="cnt-value-extra">★</span>}
            </span>
          </div>
        ))}
        {record.phones.map((value) => (
          <div className="cnt-field" key={value.key || value.value}>
            <span className="cnt-field-label">{value.label || t(locale, 'contacts.phones')}</span>
            <span className="cnt-field-value">{value.value}</span>
          </div>
        ))}
        {record.website && (
          <div className="cnt-field">
            <span className="cnt-field-label">{t(locale, 'contacts.website')}</span>
            <span className="cnt-field-value">{record.website}</span>
          </div>
        )}
        {record.birthday && (
          <div className="cnt-field">
            <span className="cnt-field-label">{t(locale, 'contacts.birthday')}</span>
            <span className="cnt-field-value">{record.birthday}</span>
          </div>
        )}
        {record.postalAddress && (
          <div className="cnt-field">
            <span className="cnt-field-label">{t(locale, 'contacts.address')}</span>
            <span className="cnt-field-value">{record.postalAddress}</span>
          </div>
        )}
        {record.tags && (
          <div className="cnt-field">
            <span className="cnt-field-label">{t(locale, 'contacts.tags')}</span>
            <span className="cnt-field-value">{record.tags}</span>
          </div>
        )}
        {record.notes && (
          <div className="cnt-field">
            <span className="cnt-field-label">{t(locale, 'contacts.notes')}</span>
            <span className="cnt-field-value">{record.notes}</span>
          </div>
        )}
      </div>
    </div>
  )
}
