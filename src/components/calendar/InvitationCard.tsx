/**
 * 邮件内邀请卡（B8，对标上游 invitation.slint）。
 *
 * 自取数：给 messageId 即渲染（无日历数据的消息渲染 null，阅读器可以
 * 无条件挂载）。三态答复（接受/可能/拒绝）经 `calendar/rsvp`（core
 * answer_invitation：先入日历再答复）；「加入日历」走 `calendar/invitationAdd`
 * （不答复只入日历）。状态条覆盖取消/更新/隔离（Spam/Trash/被屏蔽）。
 *
 * 答复后的状态保持：core 的 rsvpStatus 落在事件行上，卡片按最新卡数据
 * 显示「你的答复」，重复答复安全（幂等更新）。
 */

import { useCallback, useEffect, useState } from 'react'
import { toast } from 'sonner'
import type { CalInvitationCard } from '../../lib/rpc/calendar'
import { addInvitation, invitationCard, rsvpEvent } from '../../lib/rpc/calendar'
import { useUI } from '../../stores/ui'
import { t } from '../../lib/i18n'
import { rsvpAnswerOf } from './util'
import '../../styles/calendar.css'

export interface InvitationCardProps {
  /** 邮件消息 id（携带 text/calendar 或会议引用） */
  messageId: number
}

/** 数据加载失败的短占位（不打扰阅读器布局） */
function CardSkeleton({ locale, error }: { locale: string; error: boolean }) {
  if (!error) return null
  return <div className="cal-card-note">{t(locale, 'calendar.card.failed')}</div>
}

export function InvitationCard({ messageId }: InvitationCardProps) {
  const locale = useUI((state) => state.locale)
  const [card, setCard] = useState<CalInvitationCard | null>(null)
  const [error, setError] = useState(false)
  const [busy, setBusy] = useState<'rsvp' | 'add' | null>(null)

  const load = useCallback(async () => {
    try {
      const result = await invitationCard(messageId)
      setCard(result.card)
      setError(false)
    } catch {
      setError(true)
    }
  }, [messageId])

  useEffect(() => {
    void load()
  }, [load])

  if (!card) return <CardSkeleton locale={locale} error={error} />

  const answer = rsvpAnswerOf(card.myAnswer)
  const canAnswer = !card.keptOut && !card.cancelled && !card.organized && Boolean(card.invitedAs)

  const respond = async (choice: 'accept' | 'maybe' | 'decline') => {
    setBusy('rsvp')
    try {
      await rsvpEvent(messageId, choice, card.recurrenceId ?? undefined)
      toast.success(t(locale, rsvpKey(choice)))
      await load()
    } catch (cause) {
      toast.error(cause instanceof Error ? cause.message : t(locale, 'calendar.card.failed'))
    } finally {
      setBusy(null)
    }
  }

  const addToCalendar = async () => {
    setBusy('add')
    try {
      if (card.eventId !== null) {
        toast.success(t(locale, 'calendar.card.added'))
        return
      }
      await addInvitation(messageId)
      toast.success(t(locale, 'calendar.card.added'))
      await load()
    } catch (cause) {
      toast.error(cause instanceof Error ? cause.message : t(locale, 'calendar.card.failed'))
    } finally {
      setBusy(null)
    }
  }

  const kindLabel = t(locale, `calendar.card.kind.${card.kind}`)
  const when = new Intl.DateTimeFormat(locale, {
    dateStyle: 'full',
    timeStyle: card.allDay ? undefined : 'short',
  }).format(new Date(card.startsAt))

  return (
    <div className="cal-card" data-testid="invitation-card" data-kind={card.kind}>
      <div className="cal-card-head">
        <span className="cal-card-kind">{kindLabel}</span>
        {card.cancelled && <span className="cal-card-status is-cancelled">{t(locale, 'calendar.card.cancelled')}</span>}
        {!card.cancelled && card.outOfDate && <span className="cal-card-status is-updated">{t(locale, 'calendar.card.outOfDate')}</span>}
        {card.keptOut && <span className="cal-card-status is-kept">{t(locale, 'calendar.card.keptOut')}</span>}
      </div>

      <div className="cal-card-title">{card.title ?? '—'}</div>
      <div className="cal-card-when">
        {when}
        {card.allDay && <span className="cal-card-allday"> · {t(locale, 'calendar.allDay')}</span>}
        {card.repeats && <span className="cal-card-allday"> · {t(locale, 'calendar.repeats')}</span>}
      </div>
      {card.location && <div className="cal-card-line">{card.location}</div>}
      {card.joinUrl && (
        <a className="cal-card-link" href={card.joinUrl} target="_blank" rel="noreferrer">
          {t(locale, 'calendar.card.join')}
        </a>
      )}
      {card.organizer && (
        <div className="cal-card-line">
          {t(locale, 'calendar.card.organizer')}: {card.organizer.name || card.organizer.email}
        </div>
      )}

      {card.conflicts.length > 0 && !card.cancelled && (
        <div className="cal-card-conflicts">
          {t(locale, 'calendar.card.conflicts')}: {card.conflicts.join(' / ')}
        </div>
      )}

      {card.attendees.length > 0 && (
        <div className="cal-card-guests">
          <span>{t(locale, 'calendar.card.guests', { count: card.attendees.length })}:</span>
          {card.attendees.map((guest) => (
            <span key={guest.email} className="cal-guest">
              {guest.name || guest.email}
              {guest.partstat && guest.partstat !== 'NEEDS-ACTION' && (
                <span className="cal-badge">{partstatLabel(guest.partstat, locale)}</span>
              )}
            </span>
          ))}
        </div>
      )}

      {card.answer && (
        <div className="cal-card-note">
          {t(locale, 'calendar.card.answeredBy', {
            name: card.answer.name || card.answer.email,
            answer: partstatLabel(card.answer.partstat ?? '', locale),
          })}
        </div>
      )}

      {answer && (
        <div className="cal-card-note">
          {t(locale, 'calendar.card.yourAnswer')}: {t(locale, rsvpKey(answer))}
        </div>
      )}
      {!card.invitedAs && !card.organized && <div className="cal-card-note">{t(locale, 'calendar.card.notInvited')}</div>}

      <div className="cal-card-actions">
        <div className="cal-rsvp" role="group" aria-label={t(locale, 'calendar.card.yourAnswer')}>
          <button type="button" aria-pressed={answer === 'accept'} disabled={!canAnswer || busy !== null} onClick={() => void respond('accept')}>
            {t(locale, 'calendar.card.accept')}
          </button>
          <button type="button" className="is-maybe" aria-pressed={answer === 'maybe'} disabled={!canAnswer || busy !== null} onClick={() => void respond('maybe')}>
            {t(locale, 'calendar.card.maybe')}
          </button>
          <button type="button" className="is-decline" aria-pressed={answer === 'decline'} disabled={!canAnswer || busy !== null} onClick={() => void respond('decline')}>
            {t(locale, 'calendar.card.decline')}
          </button>
        </div>
        <button type="button" className="cal-btn" disabled={busy !== null || card.keptOut} onClick={() => void addToCalendar()}>
          {t(locale, 'calendar.card.addToCalendar')}
        </button>
      </div>
    </div>
  )
}

function partstatLabel(partstat: string, locale: string): string {
  if (partstat === 'ACCEPTED') return t(locale, 'calendar.rsvp.accepted')
  if (partstat === 'TENTATIVE') return t(locale, 'calendar.rsvp.tentative')
  if (partstat === 'DECLINED') return t(locale, 'calendar.rsvp.declined')
  return partstat
}

/** 协议答案 → 答复文案键 */
function rsvpKey(answer: 'accept' | 'maybe' | 'decline'): string {
  if (answer === 'accept') return 'calendar.rsvp.accepted'
  if (answer === 'maybe') return 'calendar.rsvp.tentative'
  return 'calendar.rsvp.declined'
}
