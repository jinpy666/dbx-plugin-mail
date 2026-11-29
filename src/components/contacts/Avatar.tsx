/**
 * 联系人头像：`contact/photo` 取字节（base64），缺失时回落姓名首字母。
 * photoHash 不变时不重复请求，避免列表滚动期间反复取图。
 */
import { useEffect, useState } from 'react'
import { contactPhoto } from '../../lib/rpc/contacts'

interface Props {
  id: number
  name: string
  email: string
  photoHash: string | null
  large?: boolean
}

/** 取显示名的首两个可见字符作为占位 */
function initials(name: string, email: string): string {
  const source = name.trim() || email.trim()
  if (!source) return '?'
  const parts = source.split(/\s+/).filter(Boolean)
  if (parts.length >= 2) return (parts[0][0] + parts[1][0]).toUpperCase()
  return source.slice(0, 2).toUpperCase()
}

export function ContactAvatar({ id, name, email, photoHash, large }: Props) {
  const [photo, setPhoto] = useState<{ data: string; mime: string } | null>(null)

  useEffect(() => {
    let cancelled = false
    setPhoto(null)
    const hash = photoHash ?? ''
    if (!hash && id <= 0) return
    void contactPhoto(id || undefined, hash || undefined)
      .then((result) => {
        if (cancelled || !result.dataBase64) return
        setPhoto({ data: result.dataBase64, mime: result.mime ?? 'image/jpeg' })
      })
      .catch(() => {})
    return () => {
      cancelled = true
    }
  }, [id, photoHash])

  return (
    <span className={`cnt-avatar${large ? ' large' : ''}`} aria-hidden={true}>
      {photo ? (
        <img src={`data:${photo.mime};base64,${photo.data}`} alt="" />
      ) : (
        initials(name, email)
      )}
    </span>
  )
}
