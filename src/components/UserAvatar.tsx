import { useState } from 'react'

export function UserAvatar({ login, url, picture }: { login: string; url?: unknown; picture?: unknown }) {
  const [failedUrl, setFailedUrl] = useState<string | null>(null)
  const imageUrl = httpsImageUrl(url) ?? httpsImageUrl(picture)
  const initial = login.match(/\p{L}/u)?.[0].toLocaleUpperCase('ru-RU') ?? 'А'
  return <span className="avatar" aria-hidden="true">
    {imageUrl && imageUrl !== failedUrl
      ? <img src={imageUrl} alt="" decoding="async" referrerPolicy="no-referrer" onError={() => setFailedUrl(imageUrl)} />
      : Array.from(initial)[0]}
  </span>
}

function httpsImageUrl(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > 2048) return null
  try {
    const url = new URL(value.trim())
    return url.protocol === 'https:' && !url.username && !url.password ? url.href : null
  } catch {
    return null
  }
}
