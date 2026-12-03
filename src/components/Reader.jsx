// Reading screen. Two engines, chosen in Settings:
//  - 'mushaf': exact Madani mushaf page (QCF v2 glyph fonts)
//  - 'list':   ayah list with translation/transliteration/audio aids
// Records progress on finish either way.

import { useEffect, useRef, useState, useCallback } from 'react'
import { useNavigate, useLocation } from 'react-router-dom'
import { getPage, getMushafPage, TOTAL_PAGES } from '../utils/api'
import {
  getLastPage,
  getSettings,
  setSetting,
  recordPageRead,
  snapshotProgress,
  restoreProgress,
  isBookmarked,
  toggleBookmark,
} from '../utils/storage'
import { reportRead } from '../utils/sync'
import { schedulePush } from '../utils/cloudSync'
import AyahCard from './AyahCard'
import MushafPage from './MushafPage'
import JumpSheet from './JumpSheet'
import ReadingOptions from './ReadingOptions'
import Sheet from './ui/Sheet'
import { ensurePageFont } from '../utils/fonts'
import { useWakeLock } from '../utils/useWakeLock.jsx'
import { useLang } from '../utils/i18n.jsx'

// Distance between the first two active touch points (for pinch scaling).
function touchDist(touches) {
  const dx = touches[0].clientX - touches[1].clientX
  const dy = touches[0].clientY - touches[1].clientY
  return Math.hypot(dx, dy) || 1
}

function Spinner() {
  const { t } = useLang()
  return (
    <div className="flex flex-col items-center gap-4 py-24 text-muted">
      <div className="h-8 w-8 animate-spin rounded-full border-2 border-teal/20 border-t-teal" />
      <p className="text-sm">{t('reader.loading')}</p>
    </div>
  )
}

export default function Reader() {
  const navigate = useNavigate()
  const location = useLocation()
  const { t } = useLang()
  const [settings, setSettings] = useState(() => getSettings())
  const mode = settings.readingView === 'list' ? 'list' : 'mushaf'

  // Open to an explicit target page when one is passed via navigation (search /
  // Saved / a jump), otherwise resume at the saved reading position. A jump
  // target only changes what we *view* — it never rewrites reading progress.
  const [page, setPage] = useState(() => location.state?.page ?? getLastPage())
  const [data, setData] = useState(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState(false)
  const [playingIndex, setPlayingIndex] = useState(null)
  const [loadingAudio, setLoadingAudio] = useState(null) // index buffering
  const [completion, setCompletion] = useState(null) // null | {justCompleted}
  const [undo, setUndo] = useState(null) // null | {snapshot, page} — reverse a mark
  const [glyphPages, setGlyphPages] = useState(() => new Set()) // QCF fonts ready
  const glyphRetriesRef = useRef(0) // background self-heal attempts for this page
  const [showJump, setShowJump] = useState(false)
  const [showOptions, setShowOptions] = useState(false)
  const [showMenu, setShowMenu] = useState(false)
  const [bookmarked, setBookmarked] = useState(false)

  const audioRef = useRef(null)
  const scrollRef = useRef(null)
  const touchStart = useRef(null)
  // Pinch-to-zoom the reading area (transient, per reading session).
  const [zoom, setZoom] = useState(1)
  const zoomRef = useRef(1)
  const pinchRef = useRef(null) // { startDist, startZoom } while two fingers down
  const multiTouchRef = useRef(false)
  const playlistRef = useRef([]) // global ayah numbers for the current page
  const pageAyahsRef = useRef({ page: null, numbers: null }) // cache for mushaf
  const pageRef = useRef(page) // live page, for guards after awaits
  pageRef.current = page

  // Keep the screen on while reading — no dimming mid-page.
  useWakeLock(true)

  // --- swipe to turn pages -------------------------------------------------
  // The mushaf reads right-to-left, so we follow Arabic-book paging: swiping
  // right advances to the next page, swiping left goes back. Only horizontal,
  // deliberate swipes count — vertical scrolling and taps are left alone.
  function onTouchStart(e) {
    if (e.touches.length === 2) {
      // Two fingers → begin a pinch; suppress swipe paging for this gesture.
      multiTouchRef.current = true
      pinchRef.current = { startDist: touchDist(e.touches), startZoom: zoomRef.current }
      return
    }
    const t = e.changedTouches[0]
    touchStart.current = { x: t.clientX, y: t.clientY, t: Date.now() }
  }
  function onTouchEnd(e) {
    // While (or just after) a pinch, don't treat the lift as a page swipe.
    if (multiTouchRef.current) {
      pinchRef.current = null
      if (e.touches.length === 0) multiTouchRef.current = false
      touchStart.current = null
      return
    }
    const s = touchStart.current
    touchStart.current = null
    if (!s || !data || loading || error || showJump || showOptions || completion) return
    const t = e.changedTouches[0]
    const dx = t.clientX - s.x
    const dy = t.clientY - s.y
    // Horizontal-dominant, far enough, and quick enough to be a real swipe.
    if (Date.now() - s.t > 600) return
    if (Math.abs(dx) < 60 || Math.abs(dx) < Math.abs(dy) * 1.5) return
    if (dx > 0) goToNext()
    else goToPrev()
  }

  // Live pinch handling needs a non-passive listener so it can preventDefault
  // (native page pinch-zoom is disabled, but this stops the container scrolling
  // mid-pinch). Between MIN and MAX, the reading area scales via CSS zoom.
  useEffect(() => {
    const el = scrollRef.current
    if (!el) return
    function onMove(ev) {
      if (ev.touches.length !== 2 || !pinchRef.current) return
      const ratio = touchDist(ev.touches) / pinchRef.current.startDist
      const z = Math.max(1, Math.min(3, pinchRef.current.startZoom * ratio))
      zoomRef.current = z
      setZoom(z)
      ev.preventDefault()
    }
    el.addEventListener('touchmove', onMove, { passive: false })
    return () => el.removeEventListener('touchmove', onMove)
  }, [])

  // --- data loading --------------------------------------------------------
  const load = useCallback(
    async (p) => {
      setLoading(true)
      setError(false)
      stopAudio()
      try {
        const result =
          mode === 'mushaf'
            ? await getMushafPage(p)
            : await getPage(p, {
                translation: settings.showTranslation,
                translationEdition: settings.translationEdition,
                transliteration: settings.showTransliteration,
                reciter: settings.reciter,
              })
        // For the ayah list, load the QCF page fonts so each ayah renders in
        // the exact mushaf glyphs (correct tajwīd marks). Ayahs whose fonts
        // don't load fall back to the Uthmani text.
        if (mode === 'list') {
          const pages = new Set()
          for (const a of result.ayahs || []) {
            for (const w of a.words || []) pages.add(w.page)
          }
          const ready = new Set()
          await Promise.all(
            [...pages].map((pg) =>
              ensurePageFont(pg)
                .then(() => ready.add(pg))
                .catch(() => {})
            )
          )
          setGlyphPages(ready)
        }
        setData(result)
      } catch {
        setError(true)
      } finally {
        setLoading(false)
      }
    },
    [
      mode,
      settings.showTranslation,
      settings.translationEdition,
      settings.showTransliteration,
      settings.reciter,
    ]
  )

  useEffect(() => {
    load(page)
    scrollRef.current?.scrollTo({ top: 0 })
    setBookmarked(isBookmarked(page))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [page, mode, settings.translationEdition, settings.showTranslation, settings.showTransliteration, settings.reciter])

  function toggleBm() {
    toggleBookmark(page)
    setBookmarked((b) => !b)
    schedulePush()
  }

  function jumpTo(p) {
    setShowJump(false)
    if (p !== page) setPage(p)
  }

  function changeSetting(key, value) {
    setSettings(setSetting(key, value))
  }

  // A page is "already read" in this pass once you've progressed past it.
  const alreadyRead = page < getLastPage()

  // The two views use different data shapes (mushaf: lines, list: ayahs). After
  // switching views in place, `data` briefly still holds the old shape until the
  // reload lands — treat that as "not ready" so we show the spinner, not a crash.
  const dataReady = mode === 'mushaf' ? !!data?.lines : !!data?.ayahs

  // --- audio (list per-ayah, mushaf whole-page) ----------------------------
  function stopAudio() {
    if (audioRef.current) {
      audioRef.current.pause()
      audioRef.current = null
    }
    setPlayingIndex(null)
    setLoadingAudio(null)
  }

  // Recitations stream from the islamic.network CDN by global ayah number. Not
  // every reciter is hosted at every bitrate, so try a few until one loads
  // (otherwise that reciter would be silent).
  const AUDIO_BITRATES = [128, 64, 192]
  function audioSrc(globalNumber, edition, br) {
    return `https://cdn.islamic.network/quran/audio/${br}/${edition}/${globalNumber}.mp3`
  }

  // Plays ayah `index` of playlistRef (global ayah numbers), auto-advancing to
  // the end of the page. Shared by the list (per-ayah) and mushaf (whole-page).
  function playIndex(index, brIdx = 0) {
    const numbers = playlistRef.current
    const number = numbers[index]
    if (!number) {
      stopAudio()
      return
    }
    if (audioRef.current) audioRef.current.pause()

    const audio = new Audio(audioSrc(number, settings.reciter, AUDIO_BITRATES[brIdx]))
    audioRef.current = audio
    setLoadingAudio(index) // buffering until sound actually starts
    audio.onplaying = () => {
      if (audioRef.current === audio) setLoadingAudio(null)
    }
    audio.onended = () => {
      if (index + 1 < numbers.length) playIndex(index + 1)
      else stopAudio()
    }
    audio.onerror = () => {
      if (audioRef.current !== audio) return // superseded
      if (brIdx + 1 < AUDIO_BITRATES.length) {
        playIndex(index, brIdx + 1) // this bitrate is missing — try the next
      } else if (index + 1 < numbers.length) {
        playIndex(index + 1) // give up on this ayah, continue
      } else {
        stopAudio()
      }
    }
    audio.play().catch(() => {}) // missing file is handled by onerror above
    setPlayingIndex(index)
  }

  // List view: play/pause a single tapped ayah. The list's playlist is the
  // page's ayahs in order, so the card index lines up with the playlist index.
  function togglePlay(index) {
    if (playingIndex === index) stopAudio()
    else {
      playlistRef.current = (data?.ayahs || []).map((a) => a.number)
      playIndex(index)
    }
  }

  // Mushaf view: one control recites the whole page top to bottom. Ayah numbers
  // aren't in the glyph data, so fetch them once (local-first, cached) on first
  // tap rather than on every page view.
  const pageAudioActive = playingIndex !== null || loadingAudio !== null
  async function togglePageAudio() {
    if (pageAudioActive) {
      stopAudio()
      return
    }
    let numbers = pageAyahsRef.current.page === page ? pageAyahsRef.current.numbers : null
    if (!numbers) {
      setLoadingAudio(0) // show buffering immediately while we fetch
      try {
        const res = await getPage(page)
        numbers = (res.ayahs || []).map((a) => a.number).filter(Boolean)
      } catch {
        numbers = []
      }
      pageAyahsRef.current = { page, numbers }
    }
    if (pageRef.current !== page) return // page changed mid-fetch — abandon
    if (!numbers.length) {
      stopAudio()
      return
    }
    playlistRef.current = numbers
    playIndex(0)
  }

  useEffect(() => () => stopAudio(), [])

  // --- view switching ------------------------------------------------------
  function switchToList() {
    const next = setSetting('readingView', 'list')
    setSettings(next)
  }

  // --- finishing a page ----------------------------------------------------
  // Record the current page as read (idempotent — only new pages count).
  function recordCurrent() {
    const result = recordPageRead(page)
    reportRead() // suppress today's remaining prayer-time reminders
    schedulePush() // back up progress to the cloud if sync is on
    return result
  }

  // "Mark as read": snapshot first so the mark can be reversed, record the
  // page, then move on (or celebrate a completion). The undo affordance shows
  // as a toast (normal marks) or on the completion screen (goal reached).
  function finishPage() {
    const snapshot = snapshotProgress()
    const markedPage = page
    const result = recordCurrent()
    stopAudio()
    if (!result.alreadyRead) setUndo({ snapshot, page: markedPage })
    if (result.justCompleted || result.khatmCompleted) setCompletion(result)
    else advance()
  }

  // Reverse the most recent mark: restore the exact prior state and return to
  // the page that was marked.
  function undoMark() {
    if (!undo) return
    restoreProgress(undo.snapshot)
    setCompletion(null)
    setPage(undo.page)
    setUndo(null)
    schedulePush() // sync the reverted state if cloud sync is on
  }

  // Move to the next page (wraps after the last). Used after a mark.
  function advance() {
    if (page < TOTAL_PAGES) setPage(page + 1)
    else setPage(1)
  }

  // Arrow / "read another": navigate on and dismiss any pending undo.
  function goToNext() {
    setUndo(null)
    setCompletion(null)
    advance()
  }

  function goToPrev() {
    if (page > 1) setPage(page - 1)
  }

  // Auto-dismiss the undo toast after a few seconds — but keep it while the
  // completion screen (which carries its own Undo) is showing.
  useEffect(() => {
    if (!undo || completion) return
    const id = setTimeout(() => setUndo(null), 6000)
    return () => clearTimeout(id)
  }, [undo, completion])

  // Self-heal the glyph fonts: if any page font didn't load (a transient CDN
  // failure), keep retrying in the background so the exact mushaf glyphs replace
  // the Uthmani-text fallback without the reader needing a manual reload.
  useEffect(() => {
    glyphRetriesRef.current = 0
  }, [page])
  useEffect(() => {
    if (mode !== 'list' || !data?.ayahs) return
    const needed = new Set()
    for (const a of data.ayahs) for (const w of a.words || []) needed.add(w.page)
    const missing = [...needed].filter((p) => !glyphPages.has(p))
    if (!missing.length || glyphRetriesRef.current >= 5) return
    let cancelled = false
    const id = setTimeout(async () => {
      glyphRetriesRef.current += 1
      const got = []
      await Promise.all(
        missing.map((p) => ensurePageFont(p).then(() => got.push(p)).catch(() => {}))
      )
      if (!cancelled && got.length) setGlyphPages((prev) => new Set([...prev, ...got]))
    }, 2500)
    return () => {
      cancelled = true
      clearTimeout(id)
    }
  }, [mode, data, glyphPages, page])

  // --- render --------------------------------------------------------------
  return (
    <div
      ref={scrollRef}
      className="mx-auto h-screen max-w-2xl touch-pan-y overflow-auto"
      onTouchStart={onTouchStart}
      onTouchEnd={onTouchEnd}
    >
      {/* Header: back · surah + page (tap to jump) · overflow */}
      <header className="sticky top-0 z-10 flex items-center gap-2 border-b border-teal/[0.06] bg-paper/90 px-3 py-3 backdrop-blur">
        <button
          onClick={() => navigate('/')}
          aria-label="Back to home"
          className="rounded-lg p-2 text-muted transition active:scale-90"
        >
          <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M15 18l-6-6 6-6" />
          </svg>
        </button>
        <button
          onClick={() => setShowJump(true)}
          className="min-w-0 flex-1 text-center transition active:opacity-70"
        >
          <p className="truncate t-heading">
            {data?.surahs?.length
              ? data.surahs.map((s) => s.englishName).join(' · ')
              : t('reader.page', { page })}
          </p>
          <p className="mt-0.5 flex items-center justify-center gap-1.5 text-xs text-muted">
            {t('reader.pageOf', { page, total: TOTAL_PAGES })}
            {alreadyRead && (
              <span className="inline-flex items-center gap-0.5 text-gold">
                <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <path d="M20 6 9 17l-5-5" />
                </svg>
                {t('reader.read')}
              </span>
            )}
          </p>
        </button>
        <button
          onClick={() => setShowMenu(true)}
          aria-label={t('reader.more')}
          className="rounded-lg p-2 text-muted transition active:scale-90"
        >
          <svg width="22" height="22" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
            <circle cx="5" cy="12" r="1.6" />
            <circle cx="12" cy="12" r="1.6" />
            <circle cx="19" cy="12" r="1.6" />
          </svg>
        </button>
      </header>

      {/* Body — pinch to zoom scales this region via CSS zoom */}
      <main
        className={mode === 'mushaf' ? 'px-2 pb-28 pt-2' : 'px-5 pb-32 pt-4'}
        style={zoom !== 1 ? { zoom } : undefined}
      >
        {(loading || (!error && !dataReady)) && <Spinner />}

        {!loading && error && (
          <div className="flex flex-col items-center gap-5 py-24 text-center">
            <p className="max-w-xs text-muted">{t('reader.unable')}</p>
            <button className="btn-ghost" onClick={() => load(page)}>
              {t('reader.tryAgain')}
            </button>
          </div>
        )}

        {!loading && !error && data?.lines && mode === 'mushaf' && (
          <MushafPage page={page} lines={data.lines} onSwitch={switchToList} />
        )}

        {!loading && !error && data?.ayahs && mode === 'list' && (
          <>
            {data.ayahs.map((ayah, i) => (
              <div key={ayah.number}>
                {ayah.numberInSurah === 1 && (
                  <div className="mb-4 mt-8 first:mt-2 text-center">
                    <div className="flex items-center justify-center gap-3">
                      <span className="h-px w-10 bg-gold/40" />
                      <p className="font-quran text-2xl leading-none text-teal" dir="rtl" lang="ar">
                        {ayah.surahName}
                      </p>
                      <span className="h-px w-10 bg-gold/40" />
                    </div>
                    <p className="mt-2 t-eyebrow">{ayah.surahEnglishName}</p>
                  </div>
                )}
                {ayah.showBasmalah && (
                  <p
                    className="mb-4 mt-2 text-center font-quran text-2xl leading-loose text-teal sm:text-3xl"
                    dir="rtl"
                    lang="ar"
                  >
                    بِسْمِ اللَّهِ الرَّحْمَٰنِ الرَّحِيمِ
                  </p>
                )}
                <AyahCard
                  ayah={ayah}
                  size={settings.readingSize}
                  glyphs={
                    !!ayah.words?.length &&
                    ayah.words.every((w) => glyphPages.has(w.page))
                  }
                  showTranslation={settings.showTranslation}
                  showTransliteration={settings.showTransliteration}
                  showAudio={settings.showAudio}
                  isPlaying={playingIndex === i}
                  isLoadingAudio={loadingAudio === i}
                  onTogglePlay={() => togglePlay(i)}
                />
              </div>
            ))}
          </>
        )}
      </main>

      {/* Reset-zoom pill — only while pinched in */}
      {zoom !== 1 && (
        <button
          onClick={() => {
            zoomRef.current = 1
            setZoom(1)
          }}
          className="fixed left-4 top-[4.5rem] z-20 flex items-center gap-1.5 rounded-full bg-teal px-3 py-1.5 text-xs font-semibold text-paper shadow-lg transition active:scale-95"
        >
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M3 12a9 9 0 1 0 3-6.7L3 8" />
            <path d="M3 3v5h5" />
          </svg>
          {Math.round(zoom * 100)}%
        </button>
      )}

      {/* Bottom bar: prev · Mark as read · next. The arrows only navigate; the
          centre button marks the page read (and moves on). Floats over a fade. */}
      {!loading && !error && dataReady && !completion && (
        <div className="pointer-events-none fixed inset-x-0 bottom-0 mx-auto max-w-2xl bg-gradient-to-t from-paper via-paper/90 to-transparent px-5 pb-[max(1.75rem,calc(env(safe-area-inset-bottom)+0.5rem))] pt-10">
          <div className="pointer-events-auto mx-auto flex max-w-sm items-center gap-3">
            <button
              onClick={goToPrev}
              disabled={page <= 1}
              aria-label={t('reader.prev')}
              className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full border border-teal/15 bg-paper text-teal transition active:scale-90 disabled:opacity-30"
            >
              <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="M15 18l-6-6 6-6" />
              </svg>
            </button>
            <button
              onClick={finishPage}
              className="grow rounded-full bg-teal py-3.5 text-center text-sm font-semibold text-paper shadow-card transition active:scale-[0.98]"
            >
              <span className="inline-flex items-center gap-2">
                <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <path d="M20 6 9 17l-5-5" />
                </svg>
                {t('reader.markRead')}
              </span>
            </button>
            <button
              onClick={goToNext}
              disabled={page >= TOTAL_PAGES}
              aria-label={t('reader.next')}
              className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full border border-teal/15 bg-paper text-teal transition active:scale-90 disabled:opacity-30"
            >
              <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="M9 18l6-6-6-6" />
              </svg>
            </button>
          </div>
        </div>
      )}

      {/* Undo toast — reverse an accidental mark (non-completion path) */}
      {undo && !completion && (
        <div className="pointer-events-none fixed inset-x-0 z-30 mx-auto flex max-w-2xl justify-center px-5 bottom-[calc(env(safe-area-inset-bottom)+6rem)]">
          <div className="animate-fade-in pointer-events-auto flex items-center gap-4 rounded-full bg-teal py-2.5 pl-5 pr-2.5 text-sm text-paper shadow-lg">
            <span>{t('reader.marked')}</span>
            <button
              onClick={undoMark}
              className="rounded-full bg-paper/15 px-3 py-1 font-semibold text-paper transition active:scale-95"
            >
              {t('reader.undo')}
            </button>
          </div>
        </div>
      )}

      {/* Jump-to panel: bookmarks, juz, surah */}
      {showJump && <JumpSheet onJump={jumpTo} onClose={() => setShowJump(false)} />}

      {/* Reading options: view, size, translation/transliteration/audio */}
      {showOptions && (
        <ReadingOptions
          settings={settings}
          onChange={changeSetting}
          onClose={() => setShowOptions(false)}
        />
      )}

      {/* Overflow menu: options, bookmark, jump, listen (mushaf), mark read */}
      {showMenu && (
        <Sheet title={t('reader.more')} onClose={() => setShowMenu(false)}>
          <div className="-mt-1 divide-y divide-teal/[0.06]">
            <button
              className="row"
              onClick={() => {
                setShowMenu(false)
                setShowOptions(true)
              }}
            >
              <span className="flex items-center gap-3 text-[15px] text-teal">
                <span className="w-5 text-center font-semibold">Aa</span>
                {t('reader.options')}
              </span>
            </button>
            <button className="row" onClick={toggleBm}>
              <span className={`flex items-center gap-3 text-[15px] ${bookmarked ? 'text-gold' : 'text-teal'}`}>
                <svg width="20" height="20" viewBox="0 0 24 24" fill={bookmarked ? 'currentColor' : 'none'} stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <path d="M19 21l-7-5-7 5V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2z" />
                </svg>
                {bookmarked ? t('jump.removeBookmark') : t('jump.addBookmark')}
              </span>
            </button>
            <button
              className="row"
              onClick={() => {
                setShowMenu(false)
                setShowJump(true)
              }}
            >
              <span className="flex items-center gap-3 text-[15px] text-teal">
                <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <path d="M4 6h16M4 12h16M4 18h10" />
                </svg>
                {t('jump.title')}
              </span>
            </button>
            {mode === 'mushaf' && (
              <button
                className="row"
                onClick={() => {
                  setShowMenu(false)
                  togglePageAudio()
                }}
              >
                <span className="flex items-center gap-3 text-[15px] text-teal">
                  <svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                    {pageAudioActive ? (
                      <>
                        <rect x="6" y="5" width="4" height="14" rx="1" />
                        <rect x="14" y="5" width="4" height="14" rx="1" />
                      </>
                    ) : (
                      <path d="M8 5.14v13.72a1 1 0 0 0 1.5.87l11-6.86a1 1 0 0 0 0-1.74l-11-6.86A1 1 0 0 0 8 5.14Z" />
                    )}
                  </svg>
                  {pageAudioActive ? t('reader.pausePage') : t('reader.playPage')}
                </span>
              </button>
            )}
          </div>
        </Sheet>
      )}

      {/* Completion celebration */}
      {completion && (
        <div className="fixed inset-0 z-20 flex items-center justify-center bg-paper/95 px-6 backdrop-blur">
          <div className="animate-scale-in text-center">
            <div className="mx-auto mb-6 flex h-16 w-16 items-center justify-center rounded-full bg-gold/15 text-3xl">
              {completion.khatmCompleted ? '🌙' : '✦'}
            </div>
            <p className="font-quran text-3xl leading-loose text-teal sm:text-4xl" dir="rtl" lang="ar">
              جَزَاكَ اللَّهُ خَيْرًا
            </p>
            {completion.khatmCompleted ? (
              <>
                <p className="mt-3 text-base font-semibold text-teal">
                  {t('reader.khatmTitle')}
                </p>
                <p className="mt-1 text-sm text-muted">{t('reader.khatmBody')}</p>
              </>
            ) : (
              <>
                <p className="mt-3 text-base text-muted">{t('reader.rewardYou')}</p>
                <p className="mt-1 text-sm text-gold">
                  {t('reader.streak', { n: completion.streak })}
                </p>
              </>
            )}
            <div className="mt-10 flex flex-col gap-3">
              <button className="btn-primary" onClick={goToNext}>
                {t('reader.readAnother')}
              </button>
              <button className="btn-ghost" onClick={() => { setUndo(null); navigate('/') }}>
                {t('reader.doneToday')}
              </button>
              {undo && (
                <button
                  className="mt-1 text-xs text-muted underline underline-offset-2 transition active:opacity-70"
                  onClick={undoMark}
                >
                  {t('reader.undoMistake')}
                </button>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
