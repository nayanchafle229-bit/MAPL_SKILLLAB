export function getYouTubeId(url) {
  if (!url) return null
  const m = url.match(/(?:youtube\.com\/(?:watch\?v=|embed\/|shorts\/)|youtu\.be\/)([a-zA-Z0-9_-]{11})/)
  return m ? m[1] : null
}

export function toEmbedUrl(url) {
  if (!url) return ''
  try {
    const ytId = getYouTubeId(url)
    if (ytId) return `https://www.youtube.com/embed/${ytId}?rel=0`
    return url
  } catch {
    return url
  }
}

export function isDirectVideoUrl(url) {
  if (!url) return false
  try {
    const u = new URL(url)
    return /\.(mp4|webm|ogg|m3u8)$/i.test(u.pathname)
  } catch {
    return /\.(mp4|webm|ogg|m3u8)(?:\?|#|$)/i.test(url)
  }
}

export function isPdfUrl(url) {
  if (!url) return false
  try {
    const u = new URL(url)
    return /\.pdf$/i.test(u.pathname)
  } catch {
    return /\.pdf(?:\?|#|$)/i.test(url)
  }
}

// Known external video-only embed hosts that behave like 16:9 video players
const VIDEO_HOSTS = ['vimeo.com', 'player.vimeo.com', 'dailymotion.com', 'loom.com']

export function classifyResourceUrl(url) {
  if (!url) return 'note'
  if (getYouTubeId(url)) return 'youtube'
  if (isDirectVideoUrl(url)) return 'video'
  if (isPdfUrl(url)) return 'pdf'
  try {
    const host = new URL(url).hostname.toLowerCase().replace(/^www\./, '')
    if (VIDEO_HOSTS.some((h) => host === h || host.endsWith('.' + h))) return 'video-embed'
  } catch {
    // fall through to note
  }
  return 'note'
}

export function isNoteResource(url) {
  const kind = classifyResourceUrl(url)
  return kind === 'note' || kind === 'pdf'
}
