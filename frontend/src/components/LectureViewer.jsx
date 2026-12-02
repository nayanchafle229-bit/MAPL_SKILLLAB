import React, { useEffect, useMemo, useState, useCallback } from 'react'
import { createPortal } from 'react-dom'
import {
  Maximize2, Minimize2, ExternalLink, FileText, Globe, BookOpen,
  RefreshCw, AlertTriangle, CheckCircle2, PlayCircle, Download,
  Sun, Moon, Coffee, Minus, Plus, X
} from 'lucide-react'
import api from '../api/axios'
import Markdown from './Markdown'
import { classifyResourceUrl, toEmbedUrl } from '../utils/contentType'

const ALLOWED_TAGS = new Set([
  'H1', 'H2', 'H3', 'H4', 'H5', 'H6',
  'P', 'BR', 'HR', 'DIV', 'SPAN', 'SECTION', 'ARTICLE', 'MAIN', 'HEADER',
  'UL', 'OL', 'LI', 'DL', 'DT', 'DD',
  'BLOCKQUOTE', 'PRE', 'CODE', 'KBD', 'SAMP',
  'STRONG', 'B', 'EM', 'I', 'U', 'S', 'SUB', 'SUP', 'MARK', 'SMALL',
  'A', 'IMG', 'FIGURE', 'FIGCAPTION', 'PICTURE',
  'TABLE', 'THEAD', 'TBODY', 'TFOOT', 'TR', 'TH', 'TD', 'CAPTION',
])

function sanitizeHtmlClient(rawHtml) {
  if (!rawHtml) return ''
  try {
    const doc = new DOMParser().parseFromString(rawHtml, 'text/html')
    const walk = (node) => {
      const children = Array.from(node.childNodes)
      for (const child of children) {
        if (child.nodeType === Node.ELEMENT_NODE) {
          if (!ALLOWED_TAGS.has(child.tagName)) {
            if (['SCRIPT', 'STYLE', 'IFRAME', 'OBJECT', 'EMBED', 'SVG', 'NOSCRIPT', 'FORM'].includes(child.tagName)) {
              child.remove()
              continue
            }
            // Unwrap disallowed structural wrappers safely
            while (child.firstChild) node.insertBefore(child.firstChild, child)
            child.remove()
            continue
          }
          // Strip dangerous attributes
          for (const attr of Array.from(child.attributes)) {
            const name = attr.name.toLowerCase()
            const val = attr.value || ''
            if (name.startsWith('on') || name === 'style' || name === 'class' || name === 'id') {
              child.removeAttribute(attr.name)
            } else if ((name === 'href' || name === 'src') && /^\s*(?:javascript|vbscript|data:text\/html):/i.test(val)) {
              child.removeAttribute(attr.name)
            }
          }
          if (child.tagName === 'A' && child.getAttribute('href')) {
            child.setAttribute('target', '_blank')
            child.setAttribute('rel', 'noopener noreferrer')
          }
          if (child.tagName === 'IMG') {
            child.setAttribute('loading', 'lazy')
          }
          walk(child)
        }
      }
    }
    walk(doc.body)
    return doc.body.innerHTML
  } catch {
    return ''
  }
}

const READER_THEMES = {
  dark: {
    label: 'Dark',
    icon: Moon,
    bg: 'bg-[#0f1318]',
    text: 'text-slate-200',
    muted: 'text-slate-400',
    border: 'border-white/10',
    proseClass: 'reader-theme-dark',
  },
  sepia: {
    label: 'Sepia',
    icon: Coffee,
    bg: 'bg-[#f4ecd8]',
    text: 'text-[#3d2f1e]',
    muted: 'text-[#6e5a42]',
    border: 'border-[#d8cbb0]',
    proseClass: 'reader-theme-light',
  },
  light: {
    label: 'Light',
    icon: Sun,
    bg: 'bg-white',
    text: 'text-slate-800',
    muted: 'text-slate-500',
    border: 'border-slate-200',
    proseClass: 'reader-theme-light',
  },
}

function getHostname(url) {
  try {
    return new URL(url).hostname.replace(/^www\./, '')
  } catch {
    return ''
  }
}

function useIsMobileViewport() {
  const [isMobile, setIsMobile] = useState(() =>
    typeof window !== 'undefined' ? window.innerWidth < 768 : false
  )
  useEffect(() => {
    const onResize = () => setIsMobile(window.innerWidth < 768)
    window.addEventListener('resize', onResize)
    return () => window.removeEventListener('resize', onResize)
  }, [])
  return isMobile
}

export default function LectureViewer({
  url,
  title,
  source,
  subtitle,
  isCompleted = false,
  marking = false,
  onMarkComplete,
  initialFullscreen = false,
  onExitInitialFullscreen,
}) {
  const initialKind = useMemo(() => classifyResourceUrl(url), [url])
  const isMobile = useIsMobileViewport()

  const [fullscreen, setFullscreen] = useState(initialFullscreen)
  const [resolving, setResolving] = useState(false)
  const [resolved, setResolved] = useState(null)
  const [viewMode, setViewMode] = useState('reader') // 'reader' | 'iframe'
  const [pdfMode, setPdfMode] = useState(() => (isMobile ? 'gview' : 'proxied'))
  const [pdfBlobUrl, setPdfBlobUrl] = useState('')
  const [pdfLoading, setPdfLoading] = useState(false)
  const [pdfError, setPdfError] = useState('')
  const [readerTheme, setReaderTheme] = useState('dark')
  const [fontSize, setFontSize] = useState(16)
  const [retryCounter, setRetryCounter] = useState(0)

  useEffect(() => {
    setFullscreen(initialFullscreen)
  }, [initialFullscreen])

  // Lock page scroll + support Escape in fullscreen mode
  useEffect(() => {
    if (!fullscreen) return
    const prevOverflow = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    const onKeyDown = (e) => {
      if (e.key === 'Escape') {
        setFullscreen(false)
        if (initialFullscreen && onExitInitialFullscreen) onExitInitialFullscreen()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => {
      document.body.style.overflow = prevOverflow
      window.removeEventListener('keydown', onKeyDown)
    }
  }, [fullscreen, initialFullscreen, onExitInitialFullscreen])

  const exitFullscreen = useCallback(() => {
    setFullscreen(false)
    if (initialFullscreen && onExitInitialFullscreen) onExitInitialFullscreen()
  }, [initialFullscreen, onExitInitialFullscreen])

  // Resolve non-YouTube / non-direct-video URLs via backend to bypass CORS, redirects & X-Frame-Options
  useEffect(() => {
    let active = true
    setResolved(null)
    setPdfError('')
    if (!url || initialKind === 'youtube' || initialKind === 'video') {
      setResolving(false)
      return undefined
    }

    setResolving(true)
    api.get('/content/resolve', { params: { url } })
      .then(({ data }) => {
        if (!active) return
        setResolved(data)
        if (data.kind === 'article') {
          const hasReaderContent = (data.textLength || 0) >= 150 && !!data.readerHtml
          if (data.iframeBlocked || hasReaderContent) {
            setViewMode('reader')
          } else {
            setViewMode('iframe')
          }
        } else if (data.kind === 'pdf' && data.proxyBlocked && pdfMode === 'proxied') {
          setPdfMode(isMobile ? 'gview' : 'direct')
        }
      })
      .catch(() => {
        if (!active) return
        setResolved({
          kind: initialKind === 'pdf' ? 'pdf' : 'embed-fallback',
          originalUrl: url,
          finalUrl: url,
          proxyBlocked: true,
          iframeBlocked: false,
          blockReason: 'Could not reach the content resolver service.',
        })
        if (initialKind === 'pdf' && pdfMode === 'proxied') {
          setPdfMode(isMobile ? 'gview' : 'direct')
        }
      })
      .finally(() => {
        if (active) setResolving(false)
      })

    return () => { active = false }
  }, [url, initialKind, retryCounter])

  const effectiveKind = useMemo(() => {
    if (initialKind === 'youtube') return 'youtube'
    if (initialKind === 'video') return 'video'
    if (resolved?.kind === 'pdf' || initialKind === 'pdf') return 'pdf'
    if (resolved?.kind === 'video') return 'video'
    if (resolved?.kind === 'article') return 'article'
    if (resolved?.kind === 'embed-fallback') return 'embed-fallback'
    if (resolved?.kind === 'external-blocked') return 'external-blocked'
    return 'note'
  }, [initialKind, resolved])

  const targetUrl = resolved?.finalUrl || url

  // Load PDF through authenticated backend proxy for desktop/direct embed
  useEffect(() => {
    let active = true
    let createdUrl = ''
    setPdfBlobUrl('')
    setPdfError('')

    if (resolving || effectiveKind !== 'pdf' || pdfMode !== 'proxied' || !targetUrl) {
      return undefined
    }

    setPdfLoading(true)
    api.get('/content/proxy-pdf', { params: { url: targetUrl }, responseType: 'blob' })
      .then(({ data }) => {
        if (!active) return
        createdUrl = URL.createObjectURL(new Blob([data], { type: 'application/pdf' }))
        setPdfBlobUrl(createdUrl)
      })
      .catch((err) => {
        if (!active) return
        setPdfError(err.response?.data?.message || 'Unable to load proxied PDF.')
      })
      .finally(() => {
        if (active) setPdfLoading(false)
      })

    return () => {
      active = false
      if (createdUrl) URL.revokeObjectURL(createdUrl)
    }
  }, [resolving, effectiveKind, pdfMode, targetUrl, retryCounter])

  const sanitizedReaderHtml = useMemo(
    () => sanitizeHtmlClient(resolved?.readerHtml || ''),
    [resolved?.readerHtml]
  )
  const hasUsableReader = Boolean(sanitizedReaderHtml && (resolved?.textLength || 0) >= 150)

  const isVideo = effectiveKind === 'youtube' || effectiveKind === 'video' || effectiveKind === 'video-embed'
  const themeCfg = READER_THEMES[readerTheme] || READER_THEMES.dark
  const displayDomain = getHostname(targetUrl)

  const renderToolbar = (inFullscreen) => (
    <div className="flex flex-wrap items-center justify-between gap-2 px-3 sm:px-4 py-2.5 bg-surface-raised border-b border-white/10">
      <div className="flex items-center gap-2 min-w-0 flex-1">
        <span className={`inline-flex items-center gap-1 text-[11px] font-bold uppercase tracking-wider px-2 py-0.5 rounded-md flex-shrink-0 ${
          isVideo
            ? 'bg-primary-500/15 text-primary-400 border border-primary-500/25'
            : effectiveKind === 'pdf'
              ? 'bg-amber-500/15 text-amber-400 border border-amber-500/25'
              : 'bg-secondary-500/15 text-secondary-300 border border-secondary-500/25'
        }`}>
          {isVideo ? <PlayCircle size={12} /> : <FileText size={12} />}
          {isVideo ? 'Video' : effectiveKind === 'pdf' ? 'PDF Note' : 'Lecture Note'}
        </span>
        {inFullscreen && (
          <span className="text-sm font-bold text-white truncate">{title}</span>
        )}
        {!inFullscreen && displayDomain && !isVideo && (
          <span className="text-xs text-slate-400 truncate hidden sm:inline">
            {source ? `${source} · ` : ''}{displayDomain}
          </span>
        )}
      </div>

      <div className="flex flex-wrap items-center gap-1.5 sm:gap-2 flex-shrink-0">
        {/* Article mode switcher: Reader View vs Original Webpage */}
        {effectiveKind === 'article' && hasUsableReader && (
          <div className="flex items-center bg-black/30 border border-white/10 rounded-lg p-0.5">
            <button
              type="button"
              onClick={() => setViewMode('reader')}
              className={`px-2 py-1 rounded-md text-xs font-semibold flex items-center gap-1 transition-colors ${
                viewMode === 'reader' ? 'bg-primary-500 text-[#1a1206]' : 'text-slate-300 hover:text-white'
              }`}
              title="Clean mobile & desktop Reader View"
            >
              <BookOpen size={12} />
              <span>Reader</span>
            </button>
            {!resolved?.iframeBlocked && (
              <button
                type="button"
                onClick={() => setViewMode('iframe')}
                className={`px-2 py-1 rounded-md text-xs font-semibold flex items-center gap-1 transition-colors ${
                  viewMode === 'iframe' ? 'bg-primary-500 text-[#1a1206]' : 'text-slate-300 hover:text-white'
                }`}
                title="Original webpage embed"
              >
                <Globe size={12} />
                <span className="hidden sm:inline">Webpage</span>
              </button>
            )}
          </div>
        )}

        {/* Reader controls (Theme & Font size) */}
        {effectiveKind === 'article' && viewMode === 'reader' && hasUsableReader && (
          <div className="flex items-center gap-1 bg-black/30 border border-white/10 rounded-lg px-1.5 py-0.5">
            {Object.entries(READER_THEMES).map(([key, cfg]) => {
              const Icon = cfg.icon
              return (
                <button
                  key={key}
                  type="button"
                  onClick={() => setReaderTheme(key)}
                  className={`p-1 rounded transition-colors ${
                    readerTheme === key ? 'bg-white/15 text-primary-400' : 'text-slate-400 hover:text-white'
                  }`}
                  title={`${cfg.label} theme`}
                  aria-label={`${cfg.label} theme`}
                >
                  <Icon size={13} />
                </button>
              )
            })}
            <span className="w-px h-3.5 bg-white/10 mx-0.5" />
            <button
              type="button"
              onClick={() => setFontSize((s) => Math.max(13, s - 1))}
              className="p-1 text-slate-400 hover:text-white rounded"
              title="Decrease text size"
              aria-label="Decrease text size"
            >
              <Minus size={12} />
            </button>
            <button
              type="button"
              onClick={() => setFontSize((s) => Math.min(22, s + 1))}
              className="p-1 text-slate-400 hover:text-white rounded"
              title="Increase text size"
              aria-label="Increase text size"
            >
              <Plus size={12} />
            </button>
          </div>
        )}

        {/* PDF viewer switcher */}
        {effectiveKind === 'pdf' && (
          <div className="flex items-center bg-black/30 border border-white/10 rounded-lg p-0.5">
            <button
              type="button"
              onClick={() => setPdfMode(resolved?.proxyBlocked ? 'direct' : 'proxied')}
              className={`px-2 py-1 rounded-md text-xs font-semibold transition-colors ${
                pdfMode === 'proxied' || pdfMode === 'direct' ? 'bg-primary-500 text-[#1a1206]' : 'text-slate-300 hover:text-white'
              }`}
              title="Direct PDF viewer (best on desktop)"
            >
              Direct
            </button>
            <button
              type="button"
              onClick={() => setPdfMode('gview')}
              className={`px-2 py-1 rounded-md text-xs font-semibold transition-colors ${
                pdfMode === 'gview' ? 'bg-primary-500 text-[#1a1206]' : 'text-slate-300 hover:text-white'
              }`}
              title="Mobile-friendly Web PDF viewer"
            >
              Mobile View
            </button>
          </div>
        )}

        {/* Open Original in New Tab */}
        {!isVideo && targetUrl && (
          <a
            href={targetUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-xs font-semibold bg-white/5 hover:bg-white/10 text-slate-200 border border-white/10 transition-colors"
            title="Open original note in new tab"
          >
            <ExternalLink size={13} />
            <span className="hidden sm:inline">Open Original</span>
          </a>
        )}

        {/* Mark Complete in Fullscreen */}
        {inFullscreen && onMarkComplete && (
          <button
            type="button"
            onClick={onMarkComplete}
            disabled={marking || isCompleted}
            className={`text-xs font-bold px-2.5 py-1.5 rounded-lg flex items-center gap-1.5 transition-colors ${
              isCompleted
                ? 'bg-emerald-600/20 text-emerald-400 border border-emerald-500/30 cursor-default'
                : 'bg-primary-600 hover:bg-primary-500 text-white'
            }`}
          >
            <CheckCircle2 size={13} />
            <span>{isCompleted ? (isVideo ? 'Watched' : 'Read') : (marking ? 'Saving...' : (isVideo ? 'Mark Watched' : 'Mark Read'))}</span>
          </button>
        )}

        {/* Fullscreen toggle */}
        <button
          type="button"
          onClick={() => (inFullscreen ? exitFullscreen() : setFullscreen(true))}
          className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-xs font-bold bg-primary-500/15 hover:bg-primary-500/25 text-primary-300 border border-primary-500/30 transition-colors"
          title={inFullscreen ? 'Exit Full Screen (Esc)' : 'View Full Screen'}
        >
          {inFullscreen ? <Minimize2 size={14} /> : <Maximize2 size={14} />}
          <span>{inFullscreen ? 'Exit' : 'Full Screen'}</span>
        </button>
      </div>
    </div>
  )

  const renderBody = (inFullscreen) => {
    // 1. YouTube video
    if (effectiveKind === 'youtube') {
      return (
        <div className={inFullscreen ? 'flex-1 bg-black flex items-center justify-center' : 'aspect-video bg-black'}>
          <iframe
            key={url}
            src={toEmbedUrl(url)}
            title={title || 'Lecture Video'}
            className="w-full h-full border-0"
            allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture; fullscreen"
            allowFullScreen
          />
        </div>
      )
    }

    // 2. Direct video file
    if (effectiveKind === 'video') {
      return (
        <div className={inFullscreen ? 'flex-1 bg-black flex items-center justify-center' : 'aspect-video bg-black'}>
          <video
            key={targetUrl}
            src={targetUrl}
            controls
            playsInline
            className="w-full h-full max-h-full"
          />
        </div>
      )
    }

    // 3. Loading / Resolving note or PDF
    if (resolving) {
      return (
        <div className={`${inFullscreen ? 'flex-1' : 'min-h-[380px] sm:min-h-[460px]'} flex flex-col items-center justify-center p-8 text-center bg-surface-base/70`}>
          <div className="w-10 h-10 border-4 border-primary-500/20 border-t-primary-400 rounded-full animate-spin mb-4" />
          <p className="text-sm font-semibold text-white">Loading lecture note...</p>
          <p className="text-xs text-slate-400 mt-1">Checking server redirects and preparing mobile &amp; desktop view</p>
        </div>
      )
    }

    // 4. PDF Note
    if (effectiveKind === 'pdf') {
      const containerCls = inFullscreen ? 'flex-1 min-h-0 flex flex-col bg-slate-900' : 'h-[70vh] min-h-[420px] max-h-[820px] flex flex-col bg-slate-900'
      if (pdfMode === 'gview') {
        const gviewUrl = `https://docs.google.com/gview?embedded=true&url=${encodeURIComponent(targetUrl)}`
        return (
          <div className={containerCls}>
            <iframe
              key={gviewUrl}
              src={gviewUrl}
              title={title || 'PDF Note'}
              className="w-full flex-1 border-0 bg-white"
              allowFullScreen
            />
            <div className="px-3 py-2 bg-surface-raised/90 border-t border-white/10 flex flex-wrap items-center justify-between gap-2 text-xs text-slate-400">
              <span>If the PDF preview is blank on your network, switch to Direct or open it in a new tab.</span>
              <a href={targetUrl} target="_blank" rel="noopener noreferrer" className="text-primary-400 font-semibold hover:underline inline-flex items-center gap-1">
                <Download size={12} /> Open / Download PDF
              </a>
            </div>
          </div>
        )
      }

      if (pdfMode === 'direct') {
        return (
          <div className={containerCls}>
            <iframe
              key={targetUrl}
              src={`${targetUrl}#view=FitH`}
              title={title || 'PDF Note'}
              className="w-full flex-1 border-0 bg-white"
              allowFullScreen
            />
            <div className="px-3 py-2 bg-surface-raised/90 border-t border-white/10 flex flex-wrap items-center justify-between gap-2 text-xs text-slate-400">
              <span>If the PDF does not render in your browser, try Mobile View or open directly.</span>
              <a href={targetUrl} target="_blank" rel="noopener noreferrer" className="text-primary-400 font-semibold hover:underline inline-flex items-center gap-1">
                <Download size={12} /> Open / Download PDF
              </a>
            </div>
          </div>
        )
      }

      if (pdfLoading) {
        return (
          <div className={`${inFullscreen ? 'flex-1' : 'min-h-[420px]'} flex flex-col items-center justify-center p-8 text-center bg-surface-base/70`}>
            <div className="w-10 h-10 border-4 border-amber-500/20 border-t-amber-400 rounded-full animate-spin mb-4" />
            <p className="text-sm font-semibold text-white">Loading PDF document...</p>
          </div>
        )
      }

      if (pdfError || !pdfBlobUrl) {
        return (
          <div className={containerCls}>
            <iframe
              key={targetUrl}
              src={`${targetUrl}#view=FitH`}
              title={title || 'PDF Note'}
              className="w-full flex-1 border-0 bg-white"
              allowFullScreen
            />
            <div className="px-3 py-2 bg-surface-raised/90 border-t border-white/10 flex flex-wrap items-center justify-between gap-2 text-xs text-slate-400">
              <span>Loaded directly in browser. On mobile, switch to Mobile View or open directly.</span>
              <div className="flex items-center gap-3">
                <button type="button" onClick={() => setPdfMode('gview')} className="text-secondary-400 font-semibold hover:underline">
                  Mobile View
                </button>
                <a href={targetUrl} target="_blank" rel="noopener noreferrer" className="text-primary-400 font-semibold hover:underline inline-flex items-center gap-1">
                  <Download size={12} /> Open / Download PDF
                </a>
              </div>
            </div>
          </div>
        )
      }

      return (
        <div className={containerCls}>
          <iframe
            key={pdfBlobUrl}
            src={`${pdfBlobUrl}#view=FitH`}
            title={title || 'PDF Note'}
            className="w-full flex-1 border-0 bg-white"
            allowFullScreen
          />
        </div>
      )
    }

    // 5. Article / Webpage Note in Reader Mode
    if (effectiveKind === 'article' && viewMode === 'reader' && hasUsableReader) {
      const containerCls = inFullscreen
        ? `flex-1 min-h-0 overflow-y-auto custom-scrollbar ${themeCfg.bg} ${themeCfg.text}`
        : `h-[68vh] min-h-[420px] max-h-[800px] overflow-y-auto custom-scrollbar ${themeCfg.bg} ${themeCfg.text}`
      return (
        <div className={containerCls}>
          <div className="max-w-3xl mx-auto px-4 sm:px-8 py-6 sm:py-8">
            {/* Article Header */}
            <div className={`pb-5 mb-6 border-b ${themeCfg.border}`}>
              <div className="flex flex-wrap items-center gap-2 mb-2">
                {(resolved?.siteName || source) && (
                  <span className="text-xs font-bold uppercase tracking-wider text-primary-500">
                    {resolved?.siteName || source}
                  </span>
                )}
                {resolved?.iframeBlocked && (
                  <span className="text-[11px] font-medium px-2 py-0.5 rounded-full bg-amber-500/15 text-amber-400 border border-amber-500/25">
                    Reader Mode (publisher blocks iframe embedding)
                  </span>
                )}
                {resolved?.redirected && (
                  <span className="text-[11px] font-medium px-2 py-0.5 rounded-full bg-secondary-500/15 text-secondary-400 border border-secondary-500/25">
                    Redirect resolved
                  </span>
                )}
              </div>
              <h2 className="text-xl sm:text-2xl font-black leading-snug tracking-tight">
                {resolved?.title || title}
              </h2>
              {resolved?.byline && (
                <p className={`text-xs mt-2 ${themeCfg.muted}`}>By {resolved.byline}</p>
              )}
            </div>

            {/* Sanitized Responsive Article Content */}
            <div
              className={`reader-article ${themeCfg.proseClass}`}
              style={{ fontSize: `${fontSize}px` }}
              dangerouslySetInnerHTML={{ __html: sanitizedReaderHtml }}
            />

            <div className={`mt-8 pt-4 border-t ${themeCfg.border} flex flex-wrap items-center justify-between gap-3 text-xs ${themeCfg.muted}`}>
              <span>Source: {displayDomain || targetUrl}</span>
              <a
                href={targetUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="text-primary-500 hover:underline font-semibold inline-flex items-center gap-1"
              >
                Read original article <ExternalLink size={12} />
              </a>
            </div>
          </div>
        </div>
      )
    }

    // 6. Article / Webpage in Direct Iframe (when allowed by server OR cloud server IP was WAF-blocked)
    const isMixedContent =
      typeof window !== 'undefined' &&
      window.location.protocol === 'https:' &&
      /^http:\/\//i.test(targetUrl)

    if (
      ((effectiveKind === 'article' && viewMode === 'iframe') || effectiveKind === 'embed-fallback') &&
      !resolved?.iframeBlocked &&
      !isMixedContent
    ) {
      const containerCls = inFullscreen
        ? 'flex-1 min-h-0 flex flex-col bg-white'
        : 'h-[70vh] min-h-[440px] max-h-[820px] flex flex-col bg-white'
      return (
        <div className={containerCls}>
          <iframe
            key={targetUrl}
            src={targetUrl}
            title={title || 'Lecture Note'}
            className="w-full flex-1 border-0"
            allowFullScreen
          />
          <div className="px-3 py-2 bg-surface-raised border-t border-white/10 flex flex-wrap items-center justify-between gap-2 text-xs text-slate-400">
            <span>If this page stays blank, the publisher may block embedded frames in your browser.</span>
            <a
              href={targetUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="text-primary-400 font-semibold hover:underline inline-flex items-center gap-1 flex-shrink-0"
            >
              <ExternalLink size={12} /> Open in New Tab
            </a>
          </div>
        </div>
      )
    }

    // 7. Fallback when server blocks both iframe & automated fetch (e.g. Cloudflare / 403 / timeout)
    return (
      <div className={`${inFullscreen ? 'flex-1' : 'min-h-[340px] sm:min-h-[400px]'} flex flex-col items-center justify-center p-6 sm:p-10 text-center bg-surface-base/70`}>
        <div className="w-14 h-14 rounded-2xl bg-amber-500/15 border border-amber-500/30 flex items-center justify-center text-amber-400 mb-4">
          <AlertTriangle size={28} />
        </div>
        <h4 className="text-lg font-bold text-white max-w-lg">{title || 'External Lecture Note'}</h4>
        <p className="text-sm text-slate-300 mt-2 max-w-md leading-relaxed">
          This publisher restricts embedded viewing or redirects inside frames
          {resolved?.blockReason ? ` (${resolved.blockReason})` : ''}.
          Open the note directly in a full browser tab to view it completely on mobile or laptop.
        </p>
        {subtitle && (
          <p className="text-xs text-slate-400 mt-2 max-w-md">{subtitle}</p>
        )}
        <div className="flex flex-wrap items-center justify-center gap-3 mt-6">
          <a
            href={targetUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="btn-primary text-sm inline-flex items-center gap-2 px-5 py-2.5"
          >
            <ExternalLink size={16} />
            <span>Open Note in New Tab</span>
          </a>
          <button
            type="button"
            onClick={() => setRetryCounter((c) => c + 1)}
            className="btn-secondary text-sm inline-flex items-center gap-2 px-4 py-2.5"
          >
            <RefreshCw size={15} />
            <span>Retry</span>
          </button>
        </div>
      </div>
    )
  }

  return (
    <>
      <div className="w-full overflow-hidden flex flex-col bg-surface-card">
        {renderToolbar(false)}
        {renderBody(false)}
      </div>

      {fullscreen && createPortal(
        <div className="fixed inset-0 z-[100] h-[100dvh] w-screen bg-[#0B0D10] flex flex-col overflow-hidden">
          {renderToolbar(true)}
          {renderBody(true)}
        </div>,
        document.body
      )}
    </>
  )
}

export function MarkdownNotesCard({ notes, title = 'Notes' }) {
  const [fullscreen, setFullscreen] = useState(false)
  const [readerTheme, setReaderTheme] = useState('dark')
  const [fontSize, setFontSize] = useState(15)

  useEffect(() => {
    if (!fullscreen) return
    const prevOverflow = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    const onKeyDown = (e) => {
      if (e.key === 'Escape') setFullscreen(false)
    }
    window.addEventListener('keydown', onKeyDown)
    return () => {
      document.body.style.overflow = prevOverflow
      window.removeEventListener('keydown', onKeyDown)
    }
  }, [fullscreen])

  if (!notes?.trim()) return null
  const themeCfg = READER_THEMES[readerTheme] || READER_THEMES.dark

  return (
    <>
      <div className="card">
        <div className="flex items-center justify-between gap-3 mb-3">
          <h3 className="font-bold text-white flex items-center gap-2">
            <FileText size={18} className="text-primary-400" />
            <span>{title}</span>
          </h3>
          <button
            type="button"
            onClick={() => setFullscreen(true)}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-bold bg-primary-500/15 hover:bg-primary-500/25 text-primary-300 border border-primary-500/30 transition-colors"
          >
            <Maximize2 size={13} />
            <span>Full Screen</span>
          </button>
        </div>
        <div className="overflow-x-auto">
          <Markdown>{notes}</Markdown>
        </div>
      </div>

      {fullscreen && createPortal(
        <div className="fixed inset-0 z-[100] h-[100dvh] w-screen bg-[#0B0D10] flex flex-col overflow-hidden">
          <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-3 bg-surface-raised border-b border-white/10">
            <div className="flex items-center gap-2 min-w-0">
              <FileText size={16} className="text-primary-400 flex-shrink-0" />
              <span className="font-bold text-white text-sm truncate">{title}</span>
            </div>
            <div className="flex items-center gap-2">
              <div className="flex items-center gap-1 bg-black/30 border border-white/10 rounded-lg px-1.5 py-0.5">
                {Object.entries(READER_THEMES).map(([key, cfg]) => {
                  const Icon = cfg.icon
                  return (
                    <button
                      key={key}
                      type="button"
                      onClick={() => setReaderTheme(key)}
                      className={`p-1 rounded transition-colors ${
                        readerTheme === key ? 'bg-white/15 text-primary-400' : 'text-slate-400 hover:text-white'
                      }`}
                      title={`${cfg.label} theme`}
                    >
                      <Icon size={13} />
                    </button>
                  )
                })}
                <span className="w-px h-3.5 bg-white/10 mx-0.5" />
                <button type="button" onClick={() => setFontSize((s) => Math.max(13, s - 1))} className="p-1 text-slate-400 hover:text-white rounded"><Minus size={12} /></button>
                <button type="button" onClick={() => setFontSize((s) => Math.min(22, s + 1))} className="p-1 text-slate-400 hover:text-white rounded"><Plus size={12} /></button>
              </div>
              <button
                type="button"
                onClick={() => setFullscreen(false)}
                className="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg text-xs font-bold bg-white/10 hover:bg-white/20 text-white transition-colors"
              >
                <X size={14} />
                <span>Exit</span>
              </button>
            </div>
          </div>
          <div className={`flex-1 min-h-0 overflow-y-auto custom-scrollbar ${themeCfg.bg} ${themeCfg.text}`}>
            <div className="max-w-3xl mx-auto px-4 sm:px-8 py-6 sm:py-10" style={{ fontSize: `${fontSize}px` }}>
              <div className={readerTheme === 'dark' ? '' : 'reader-markdown-light'}>
                <Markdown>{notes}</Markdown>
              </div>
            </div>
          </div>
        </div>,
        document.body
      )}
    </>
  )
}
