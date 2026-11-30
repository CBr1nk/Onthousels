import { useCallback, useEffect, useImperativeHandle, useRef, useState, useSyncExternalStore, type ReactNode, type Ref, type TouchEvent } from 'react'
import { EditorContent, useEditor, useEditorState, type Editor, type Extensions, type JSONContent } from '@tiptap/react'
import { Placeholder } from '@tiptap/extensions'
import { Collaboration } from '@tiptap/extension-collaboration'
import { CollaborationCaret } from '@tiptap/extension-collaboration-caret'
import type * as Y from 'yjs'
import type { Awareness } from 'y-protocols/awareness'
import {
  appendBlankItem,
  bodyOf,
  canonical,
  meta,
  REMOTE,
  removeBlankItem,
  SEED,
  setText,
  tidyBody,
  titleText,
  writeBody,
  type NoteState,
  type Person,
} from '../lib/collab'
import { hashId, isBlank, toChecklist, toText, withoutBlankEnd } from '../lib/doc'
import { Hashtags, takeTagBeforeCursor } from '../lib/hashtags'
import { AutoLinks } from '../lib/links'
import { liveNote, type LiveOptions } from '../lib/live'
import { bodyExtensions } from '../lib/schema'
import { attachTaskDrag, editorDom, whenMounted } from '../lib/tasks'
import type { Label, NoteDraft, NoteMode } from '../lib/types'
import { ChecklistIcon, PagesIcon, PencilIcon, PeopleIcon, PlusIcon, TagIcon, TextIcon, TrashIcon } from './Icons'
import { LabelPicker } from './LabelPicker'
import { SharePicker, type ShareInfo } from './SharePicker'
import { ArrangeTabs, NewTabForm } from './TabTools'

interface Together {
  doc: Y.Doc
  awareness: Awareness
  me: Person & { color: string }
  /** Draws a friend's caret, labelled with the name this person knows them by. */
  caret: (user: Record<string, string>) => HTMLElement
}

function extensionsFor(mode: NoteMode, onTag: (name: string) => void, together?: Together): Extensions {
  const placeholder = Placeholder.configure({
    placeholder: mode === 'text' ? 'Begin anywhere…' : 'List item',
    includeChildren: true,
  })
  const hashtags = Hashtags.configure({ onTag })
  const collab = together
    ? [
        Collaboration.configure({ document: together.doc, field: mode }),
        CollaborationCaret.configure({
          provider: { awareness: together.awareness },
          user: { id: together.me.userId, name: together.me.name, color: together.me.color },
          render: together.caret,
        }),
      ]
    : []
  return [...bodyExtensions(mode, Boolean(together)), placeholder, hashtags, AutoLinks, ...collab]
}

// Pencil colours for friends' carets.
const CARET_COLORS = ['#2f6690', '#b0563d', '#3f7d5a', '#8a5aa8', '#a07a1f', '#2c7c86']
export const caretColor = (userId: string) => CARET_COLORS[hashId(userId) % CARET_COLORS.length]

export interface CloseInfo {
  draft: NoteDraft
  dirty: boolean
  persisted: boolean
}

/** One of a note's pages, as saved. */
export interface PageInfo {
  id: string
  title: string
  content: JSONContent
  mode: NoteMode
  updated_at: string
}

interface Props {
  initial: NoteDraft
  isNew: boolean
  /** The note as saved now, for coming back to it from one of its pages. */
  saved?: Pick<NoteDraft, 'title' | 'content' | 'mode'>
  /** A pinned tab rather than a note on the desk: its title is the tab's name, and it isn't labelled. */
  pinned?: boolean
  /** Shared with a friend, so they may have it (or one of its pages) open too. */
  shared: boolean
  me: Person
  nameOf: (userId: string) => string
  editedAt?: string
  labelIds: string[]
  labels: Label[]
  share?: ShareInfo
  /** The note's pages, in order. */
  pages: PageInfo[]
  onSave: (draft: NoteDraft) => void
  onSavePage: (draft: NoteDraft) => void
  /** Adds a page and returns its id. */
  onAddPage: (name: string, mode: NoteMode) => string
  onRenamePage: (id: string, name: string) => void
  onReorderPages: (ids: string[]) => void
  onDeletePage: (id: string) => void
  onToggleLabel: (labelId: string, on: boolean) => void
  onCreateLabel: (name: string) => Promise<Label | null>
  onDelete: () => void
  onClose: (info: CloseInfo) => void
}

/** How far, and how briskly, a finger must move across a page to turn it. */
const SWIPE_DISTANCE = 60
const SWIPE_TIME = 700

const editedFormat = new Intl.DateTimeFormat(undefined, { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' })

/**
 * The editor sheet: a note, and when it has pages, a row of them under its title. One page is
 * open at a time, each with its own editing session; the toolbar works on whichever is open.
 */
export function NoteEditor(props: Props) {
  const { initial, isNew, pinned, shared, labelIds, labels, share, pages } = props
  const cb = useRef(props)
  cb.current = props

  const [activeId, setActiveId] = useState(initial.id)
  const [view, setView] = useState<PageView>({ editor: null, mode: initial.mode, ready: false, peers: [] })
  const [rootTitle, setRootTitle] = useState(initial.title)
  const [picking, setPicking] = useState<'labels' | 'share' | 'page' | 'arrange' | null>(null)
  const pageRef = useRef<PageHandle>(null)
  // Where the note itself stood when one of its pages was opened.
  const rootLeft = useRef<CloseInfo | null>(null)
  // A page just added, to open ready to write in.
  const fresh = useRef<string | null>(null)
  const dialogRef = useRef<HTMLDialogElement>(null)
  const sheetRef = useRef<HTMLDivElement>(null)

  const onRoot = activeId === initial.id
  const activePage = pages.find(p => p.id === activeId)

  // The open page was deleted (here, or by a friend): back to the note.
  useEffect(() => {
    if (!onRoot && !activePage) setActiveId(initial.id)
  }, [onRoot, activePage, initial.id])

  /** Leaves the open page (saving what it holds) for another; `turn` when it was swiped to. */
  const open = (id: string, turn: Turn = null) => {
    if (id === activeId) return
    const info = pageRef.current?.finish()
    if (info?.dirty) (onRoot ? cb.current.onSave : cb.current.onSavePage)(info.draft)
    if (onRoot && info) rootLeft.current = { draft: info.draft, dirty: false, persisted: info.persisted || info.dirty }
    setPicking(null)
    setTurn(turn)
    setActiveId(id)
  }

  // On a phone, swiping across the page turns to the next one (leftwards) or the one before.
  const [turn, setTurn] = useState<Turn>(null)
  const swipe = useRef<{ x: number; y: number; at: number } | null>(null)
  const swipeStart = (e: TouchEvent) => {
    const t = e.touches[0]
    const target = e.target as HTMLElement
    // Not a grip being dragged, the strip of tabs being scrolled, or a picker in use.
    const ok = pages.length > 0 && e.touches.length === 1 && !target.closest('.task-grip, .sheet-pages, .popover')
    swipe.current = ok ? { x: t.clientX, y: t.clientY, at: e.timeStamp } : null
  }
  const swipeEnd = (e: TouchEvent) => {
    const s = swipe.current
    swipe.current = null
    if (!s || picking) return
    const t = e.changedTouches[0]
    const dx = t.clientX - s.x
    const dy = t.clientY - s.y
    // Mostly sideways, far enough, and quick: not a scroll, or a slow drag across some text.
    if (Math.abs(dx) < SWIPE_DISTANCE || Math.abs(dx) < Math.abs(dy) * 2 || e.timeStamp - s.at > SWIPE_TIME) return
    if (!window.getSelection()?.isCollapsed) return
    const order = [initial.id, ...pages.map(p => p.id)]
    const next = order[order.indexOf(activeId) + (dx < 0 ? 1 : -1)]
    if (next) open(next, dx < 0 ? 'next' : 'prev')
  }

  // Keep the open page's tab in view along the strip (it may have been swiped to).
  const stripRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const strip = stripRef.current
    const tab = strip?.querySelector<HTMLElement>('[aria-selected="true"]')
    if (!strip || !tab) return
    const left = tab.getBoundingClientRect().left - strip.getBoundingClientRect().left + strip.scrollLeft
    if (left < strip.scrollLeft) strip.scrollTo({ left: left - 12, behavior: 'smooth' })
    else if (left + tab.offsetWidth > strip.scrollLeft + strip.clientWidth) {
      strip.scrollTo({ left: left + tab.offsetWidth - strip.clientWidth + 12, behavior: 'smooth' })
    }
  }, [activeId])

  const close = () => {
    const info = pageRef.current?.finish()
    if (onRoot && info) {
      cb.current.onClose(info)
      // A tag typed just before Done still counts, unless it was all the note held.
      if (info.tag && !isBlank(info.draft.title, info.draft.content)) addTag(info.tag)
      return
    }
    if (info?.dirty) cb.current.onSavePage(info.draft)
    cb.current.onClose(rootLeft.current ?? { draft: initial, dirty: false, persisted: !isNew })
  }
  const closeRef = useRef(close)
  closeRef.current = close

  // "#ideas" in the body files the note under that label, making the label if needed.
  const addTag = async (name: string) => {
    if (cb.current.pinned) return
    const label = await cb.current.onCreateLabel(name)
    if (label && !cb.current.labelIds.includes(label.id)) toggleLabel(label.id, true)
  }

  // Labels, shares and pages need a saved note to hang on.
  const toggleLabel = (labelId: string, on: boolean) => {
    pageRef.current?.ensureSaved()
    cb.current.onToggleLabel(labelId, on)
  }

  const toggleShare = (userId: string, on: boolean) => {
    pageRef.current?.ensureSaved()
    cb.current.share?.onToggle(userId, on)
  }

  const addPage = (name: string, mode: NoteMode) => {
    if (onRoot) pageRef.current?.ensureSaved()
    const id = cb.current.onAddPage(name, mode)
    fresh.current = id
    open(id)
  }

  const deletePage = (id: string) => {
    if (id === activeId) open(initial.id)
    cb.current.onDeletePage(id)
  }

  useEffect(() => {
    const dialog = dialogRef.current
    if (!dialog) return
    if (!dialog.open) dialog.showModal()
    // Reading an existing note shouldn't summon the on-screen keyboard.
    if (!isNew) sheetRef.current?.focus()
    const onCancel = (e: Event) => {
      e.preventDefault()
      closeRef.current()
    }
    dialog.addEventListener('cancel', onCancel)
    return () => dialog.removeEventListener('cancel', onCancel)
  }, [])

  const { editor, mode, ready, peers } = view
  const active = useEditorState({
    editor,
    selector: ({ editor }) => ({
      bold: editor?.isActive('bold') ?? false,
      italic: editor?.isActive('italic') ?? false,
    }),
  })

  const closePicker = useCallback(() => setPicking(null), [])

  const selectedLabels = labels.filter(l => labelIds.includes(l.id))
  const here = peers.map(p => cb.current.nameOf(p.userId) || p.name)
  const editedAt = onRoot ? props.editedAt : activePage?.updated_at

  const newPage = picking === 'page' && <NewTabForm noun="page" onAdd={addPage} onClose={closePicker} />

  const strip = pages.length > 0 && (
    <div className="sheet-pages">
      <div className="pinned-tabs" role="tablist" aria-label="Pages" ref={stripRef}>
        <button type="button" role="tab" className="pinned-tab" aria-selected={onRoot} onClick={() => open(initial.id)}>
          Overview
        </button>
        {pages.map(p => (
          <button key={p.id} type="button" role="tab" className="pinned-tab" aria-selected={p.id === activeId} onClick={() => open(p.id)}>
            {p.title.trim() || 'Untitled'}
          </button>
        ))}
      </div>
      <div className="anchor">
        <button
          type="button"
          className={`pinned-tab pinned-add${picking === 'page' ? ' on' : ''}`}
          aria-label="New page"
          title="New page"
          aria-expanded={picking === 'page'}
          onClick={() => setPicking(p => (p === 'page' ? null : 'page'))}
        >
          <PlusIcon size={16} />
        </button>
        {newPage}
      </div>
      <div className="anchor">
        <button
          type="button"
          className={`icon-btn${picking === 'arrange' ? ' on' : ''}`}
          title="Arrange pages"
          aria-label="Arrange pages"
          aria-expanded={picking === 'arrange'}
          onClick={() => setPicking(p => (p === 'arrange' ? null : 'arrange'))}
        >
          <PencilIcon size={16} />
        </button>
        {picking === 'arrange' && (
          <ArrangeTabs
            heading="Pages"
            items={pages.map(p => ({ id: p.id, name: p.title.trim() || 'Untitled' }))}
            onRename={cb.current.onRenamePage}
            onReorder={cb.current.onReorderPages}
            onDelete={item => deletePage(item.id)}
            onClose={closePicker}
          />
        )}
      </div>
    </div>
  )

  // Without pages yet, a quiet button beside the title starts the first one.
  const titleAction = pages.length === 0 && (
    <div className="anchor">
      <button
        type="button"
        className={`icon-btn${picking === 'page' ? ' on' : ''}`}
        title="Add a page"
        aria-label="Add a page"
        aria-expanded={picking === 'page'}
        onClick={() => setPicking(p => (p === 'page' ? null : 'page'))}
      >
        <PagesIcon size={19} />
      </button>
      {newPage}
    </div>
  )

  const { saved } = props
  const savedRoot = saved ? { ...initial, title: saved.title, content: saved.content, mode: saved.mode } : initial

  return (
    <dialog
      ref={dialogRef}
      className="editor-dialog"
      aria-label={rootTitle || 'Note'}
      onClick={e => {
        if (e.target === e.currentTarget) close()
      }}
    >
      <div className="sheet paper tone-0" ref={sheetRef} tabIndex={-1}>
        <div
          className="sheet-scroll"
          data-turn={turn ?? undefined}
          onTouchStart={swipeStart}
          onTouchMove={e => {
            if (e.touches.length > 1) swipe.current = null
          }}
          onTouchEnd={swipeEnd}
          onTouchCancel={() => (swipe.current = null)}
          onClick={e => {
            if (!editor || !ready || (e.target as HTMLElement).closest('button, input, a, form, .popover, .ProseMirror')) return
            // A selection dragged out past the text ends here too; leave it be.
            if (!window.getSelection()?.isCollapsed) return
            editor.commands.focus('end')
          }}
        >
          {onRoot ? (
            <Page
              key={initial.id}
              ref={pageRef}
              // Coming back from a page, start from what's saved since.
              initial={rootLeft.current ? savedRoot : initial}
              isNew={isNew && !rootLeft.current}
              root
              titleLabel={pinned ? 'Tab name' : 'Title'}
              titleMax={pinned ? 40 : 200}
              titleAction={titleAction}
              strip={strip}
              shared={shared}
              stored={saved}
              autoFocus={false}
              me={props.me}
              nameOf={props.nameOf}
              onSave={draft => cb.current.onSave(draft)}
              onTag={name => addTag(name)}
              onView={setView}
              onTitle={setRootTitle}
            />
          ) : (
            activePage && (
              <Page
                key={activePage.id}
                ref={pageRef}
                initial={{ ...activePage, space: initial.space, pinned: false }}
                isNew={false}
                root={false}
                name={activePage.title}
                heading={
                  <button type="button" className="sheet-title sheet-title-link" title="Back to the overview" onClick={() => open(initial.id)}>
                    {rootTitle.trim() || 'Untitled'}
                  </button>
                }
                strip={strip}
                shared={shared}
                stored={activePage}
                autoFocus={fresh.current === activePage.id}
                me={props.me}
                nameOf={props.nameOf}
                onSave={draft => cb.current.onSavePage(draft)}
                onView={setView}
              />
            )
          )}
          {((onRoot && selectedLabels.length > 0) || editedAt || here.length > 0) && (
            <div className="sheet-meta">
              <div className="chips">
                {onRoot &&
                  selectedLabels.map(l => (
                    <button key={l.id} type="button" className="chip chip-btn" title="Remove label" onClick={() => toggleLabel(l.id, false)}>
                      {l.name} <span aria-hidden="true">×</span>
                    </button>
                  ))}
              </div>
              {here.length > 0 && (
                <span className="here" role="status">
                  <span className="here-dot" aria-hidden="true" />
                  {here.join(', ')} {here.length === 1 ? 'is' : 'are'} here
                </span>
              )}
              {editedAt && <span className="edited">Edited {editedFormat.format(new Date(editedAt))}</span>}
            </div>
          )}
        </div>

        <div className="sheet-tools" role="toolbar" aria-label="Note tools">
          <div className="segmented" role="radiogroup" aria-label="Note type">
            <button type="button" role="radio" aria-checked={mode === 'text'} title="Text" onClick={() => pageRef.current?.switchMode('text')}>
              <TextIcon size={18} />
              <span className="hide-sm">Text</span>
            </button>
            <button
              type="button"
              role="radio"
              aria-checked={mode === 'checklist'}
              title="Checkboxes"
              onClick={() => pageRef.current?.switchMode('checklist')}
            >
              <ChecklistIcon size={18} />
              <span className="hide-sm">List</span>
            </button>
          </div>

          <span className="tool-sep" aria-hidden="true" />

          <button
            type="button"
            className={`icon-btn fmt${active?.bold ? ' on' : ''}`}
            title="Bold (Ctrl+B)"
            aria-label="Bold"
            aria-pressed={active?.bold}
            onMouseDown={e => e.preventDefault()}
            onClick={() => editor?.chain().focus().toggleBold().run()}
          >
            <b>B</b>
          </button>
          <button
            type="button"
            className={`icon-btn fmt${active?.italic ? ' on' : ''}`}
            title="Italic (Ctrl+I)"
            aria-label="Italic"
            aria-pressed={active?.italic}
            onMouseDown={e => e.preventDefault()}
            onClick={() => editor?.chain().focus().toggleItalic().run()}
          >
            <i>I</i>
          </button>

          {!pinned && (
            <div className="anchor">
              <button
                type="button"
                className={`icon-btn${picking === 'labels' ? ' on' : ''}`}
                title="Labels"
                aria-label="Labels"
                aria-expanded={picking === 'labels'}
                onClick={() => setPicking(p => (p === 'labels' ? null : 'labels'))}
              >
                <TagIcon size={19} />
              </button>
              {picking === 'labels' && (
                <LabelPicker
                  labels={labels}
                  selected={labelIds}
                  onToggle={toggleLabel}
                  onCreate={name => cb.current.onCreateLabel(name)}
                  onClose={closePicker}
                />
              )}
            </div>
          )}

          {share && (
            <div className="anchor">
              <button
                type="button"
                className={`icon-btn${picking === 'share' || shared ? ' on' : ''}`}
                title="Share"
                aria-label="Share"
                aria-expanded={picking === 'share'}
                onClick={() => setPicking(p => (p === 'share' ? null : 'share'))}
              >
                <PeopleIcon size={20} />
              </button>
              {picking === 'share' && (
                <SharePicker
                  ownerName={share.ownerName}
                  friends={share.friends}
                  selected={share.selected}
                  onToggle={toggleShare}
                  onLeave={share.onLeave}
                  onClose={closePicker}
                />
              )}
            </div>
          )}

          {share?.ownerName === undefined && (
            <button
              type="button"
              className="icon-btn"
              title={pinned ? 'Delete tab' : 'Delete'}
              aria-label={pinned ? 'Delete tab' : 'Delete note'}
              onClick={() => cb.current.onDelete()}
            >
              <TrashIcon size={19} />
            </button>
          )}

          <button type="button" className="btn-done" onClick={close}>
            Done
          </button>
        </div>
      </div>
    </dialog>
  )
}

/** Which way the open page was last turned by a swipe, for it to slide in from that side. */
type Turn = 'next' | 'prev' | null

/** What the sheet's toolbar needs from the open page. */
interface PageView {
  editor: Editor | null
  mode: NoteMode
  ready: boolean
  peers: Person[]
}

interface PageHandle {
  /** Stops autosaving and says where things stand; whoever closes it decides about saving. */
  finish: () => CloseInfo & { tag: string | null }
  switchMode: (mode: NoteMode) => void
  /** Saves now if it never has been. */
  ensureSaved: () => void
}

interface PageProps {
  ref: Ref<PageHandle>
  initial: NoteDraft
  isNew: boolean
  /** The note itself, rather than one of its pages: its title is typed here, and it takes #tags. */
  root: boolean
  /** For a page: its name, which is kept by the page list rather than typed here. */
  name?: string
  titleLabel?: string
  titleMax?: number
  /** Shown in place of the title box (on a page: the note's title). */
  heading?: ReactNode
  /** Beside the title. */
  titleAction?: ReactNode
  /** Between the title and the text. */
  strip?: ReactNode
  shared: boolean
  /** As it's saved now (by this person, or a friend), so a save that would add nothing is skipped. */
  stored?: NoteState
  autoFocus: boolean
  me: Person
  nameOf: (userId: string) => string
  onSave: (draft: NoteDraft) => void
  onTag?: (name: string) => void
  onView: (view: PageView) => void
  onTitle?: (title: string) => void
}

const fingerprint = (d: NoteState) => canonical({ title: d.title, mode: d.mode, content: d.content })

/** A note as it would be saved: a checklist one line to an item, without the empty items at its end. */
const asSaved = (d: NoteState): NoteState => {
  const content = tidyBody(d.mode, d.content)
  return { title: d.title, mode: d.mode, content: d.mode === 'checklist' ? withoutBlankEnd(content) : content }
}

// After a friend's change, wait a little longer before saving: they'll most likely have saved it already.
const SAVE_AFTER = 700
const SAVE_AFTER_FRIEND = 2500

/**
 * One note or page being edited, as a shared document so friends can write in it at the same time
 * (see lib/live.ts). What's saved is read from that document, not from the editor on screen.
 */
function Page(props: PageProps) {
  const { ref, initial, isNew, root, shared } = props
  const cb = useRef(props)
  cb.current = props

  const options = (): LiveOptions => ({
    shared: cb.current.shared,
    me: cb.current.me,
    saved: () => cb.current.initial,
  })
  // A note nobody else has is built from what's saved straight away; a shared one waits to hear
  // whether a friend already has it open. (It may still be here from a moment ago, already built.)
  const [live] = useState(() => liveNote(initial.id, options()))
  const { doc, awareness } = live
  const { ready, peers } = useSyncExternalStore(live.subscribe, live.getSnapshot)
  useEffect(() => live.hold(options(), true), [live])
  useEffect(() => live.configure(options()), [live, shared])

  const [title, setTitle] = useState(() => (live.ready ? titleText(doc).toString() : initial.title))
  const [mode, setMode] = useState<NoteMode>(() => (live.ready && meta(doc).get('mode')) || initial.mode)

  const titleRef = useRef(title)
  const modeRef = useRef(mode)
  const dirty = useRef(false)
  const persisted = useRef(!isNew)
  const timer = useRef<number | undefined>(undefined)
  const focusBody = useRef(isNew || props.autoFocus)
  // The empty line this person's list opened with, to take away again if it stays empty.
  const blankLine = useRef<Y.XmlElement | null>(null)

  /** The note as it stands, ready to save; null if the shared document can't be read. */
  const draft = (): NoteDraft | null => {
    const body = live.ready ? bodyOf(doc, modeRef.current) : initial.content
    if (!body) return null
    const title = root ? titleRef.current : (cb.current.name ?? titleRef.current)
    return { ...asSaved({ title, mode: modeRef.current, content: body }), id: initial.id, space: initial.space, pinned: initial.pinned }
  }

  // What was last saved, so a save that would change nothing (opening a list adds a line and
  // closing takes it away again) doesn't mark the note as edited.
  const lastSaved = useRef<string | null>(null)
  lastSaved.current ??= fingerprint(asSaved(initial))
  const lastDraft = useRef<NoteDraft>(initial)
  /** Saved like this already (by a friend, most likely, or this person a moment ago). */
  const isStored = (f: string) => cb.current.stored !== undefined && f === fingerprint(asSaved(cb.current.stored))

  const save = (force = false) => {
    window.clearTimeout(timer.current)
    timer.current = undefined
    if (!dirty.current && !force) return
    dirty.current = false
    const d = draft()
    if (!d) return
    const f = fingerprint(d)
    if (f === lastSaved.current && !force) return
    lastSaved.current = f
    lastDraft.current = d
    if (isStored(f) && !force) return
    persisted.current = true
    cb.current.onSave(d)
  }
  // Autosave shortly after a pause, whoever was writing.
  const touch = (friend: boolean) => {
    dirty.current = true
    // A friend's typing doesn't put off a save of this person's own.
    if (friend && timer.current !== undefined) return
    window.clearTimeout(timer.current)
    timer.current = window.setTimeout(() => save(), friend ? SAVE_AFTER_FRIEND : SAVE_AFTER)
  }
  const touchRef = useRef(touch)
  touchRef.current = touch

  // Title and mode live in the shared document too, so a friend's changes show up here.
  useEffect(() => {
    const m = meta(doc)
    const t = titleText(doc)
    const onMeta = () => {
      const next = m.get('mode')
      if (!next || next === modeRef.current) return
      modeRef.current = next
      setMode(next)
    }
    const onTitle = () => {
      titleRef.current = t.toString()
      setTitle(titleRef.current)
      if (cb.current.root) cb.current.onTitle?.(titleRef.current)
    }
    const onUpdate = (_: Uint8Array, origin: unknown) => {
      if (origin !== SEED && live.ready) touchRef.current(origin === REMOTE)
    }
    m.observe(onMeta)
    t.observe(onTitle)
    doc.on('update', onUpdate)
    return () => {
      m.unobserve(onMeta)
      t.unobserve(onTitle)
      doc.off('update', onUpdate)
    }
  }, [doc, live])

  // Friends' names on their carets, as this person knows them. The name is drawn by CSS from an
  // attribute rather than written into the page: text there could be taken up into the line beside
  // it (a phone's keyboard does this when it splits a line next to a friend's caret).
  const caret = useCallback((user: Record<string, string>) => {
    const el = document.createElement('span')
    el.className = 'collab-caret'
    el.style.setProperty('--caret', user.color)
    el.dataset.name = cb.current.nameOf(user.id) || user.name
    return el
  }, [])

  const editor = useEditor(
    {
      // Until the shared document is in hand, show what's saved without letting it be edited.
      extensions: extensionsFor(
        mode,
        name => cb.current.onTag?.(name),
        ready ? { doc, awareness, me: { ...props.me, color: caretColor(props.me.userId) }, caret } : undefined,
      ),
      content: ready ? undefined : tidyBody(initial.mode, initial.content),
      editable: ready,
      editorProps: { attributes: { class: 'prose editor-prose', 'aria-label': root ? 'Note' : `Page: ${props.name ?? ''}` } },
    },
    [mode, ready],
  )

  useEffect(() => {
    cb.current.onView({ editor, mode, ready, peers })
  }, [editor, mode, ready, peers])

  // A list opens on a fresh line at the end, ready to type into; it's dropped again if it stays empty.
  useEffect(() => {
    const list = mode === 'checklist'
    if (!editor || !ready || !(focusBody.current || list)) return
    // Once the editor is on screen; and it may be torn down (mode switch, StrictMode remount)
    // before the frame fires.
    let frame = 0
    const cancel = whenMounted(editor, () => {
      frame = requestAnimationFrame(() => {
        if (!editorDom(editor)) return
        if (list) blankLine.current = appendBlankItem(doc) ?? blankLine.current
        editor.commands.focus('end')
      })
    })
    return () => {
      cancel()
      cancelAnimationFrame(frame)
    }
  }, [editor, ready, mode, doc])

  // List items can be dragged by their grips to reorder and nest them.
  useEffect(() => {
    if (!editor || !ready || mode !== 'checklist') return
    return attachTaskDrag(editor)
  }, [editor, ready, mode])

  useEffect(() => () => window.clearTimeout(timer.current), [])

  // When a phone's keyboard opens, the sheet shrinks to the space above it (see viewport.ts);
  // keep the line being written on in sight.
  useEffect(() => {
    const vv = window.visualViewport
    if (!editor || !vv) return
    const onResize = () => {
      if (editorDom(editor) && editor.isFocused) editor.commands.scrollIntoView()
    }
    vv.addEventListener('resize', onResize)
    return () => vv.removeEventListener('resize', onResize)
  }, [editor])

  useImperativeHandle(ref, () => ({
    finish: () => {
      const tag = root && editor && live.ready && editorDom(editor) ? takeTagBeforeCursor(editor) : null
      // Take the empty line off the end again, for anyone else who has the list open too.
      if (blankLine.current && live.ready) removeBlankItem(blankLine.current)
      blankLine.current = null
      window.clearTimeout(timer.current)
      timer.current = undefined
      // Whoever finished it saves it now, so leaving doesn't save it again.
      dirty.current = false
      const d = draft()
      // Unreadable (which shouldn't happen): leave what's saved as it is.
      if (!d) return { draft: lastDraft.current, dirty: false, persisted: persisted.current, tag }
      const f = fingerprint(d)
      const info = { draft: d, dirty: f !== lastSaved.current && !isStored(f), persisted: persisted.current, tag }
      lastSaved.current = f
      return info
    },
    switchMode: next => {
      if (next === modeRef.current || !live.ready) return
      const current = bodyOf(doc, modeRef.current)
      if (!current) return
      blankLine.current = null
      focusBody.current = true
      // Everyone with it open switches with it.
      writeBody(doc, next, next === 'checklist' ? toChecklist(current) : toText(current))
    },
    ensureSaved: () => {
      if (!persisted.current) save(true)
    },
  }))

  return (
    <>
      <div className="sheet-title-row">
        {root ? (
          <input
            className="sheet-title"
            placeholder={props.titleLabel}
            value={title}
            maxLength={props.titleMax}
            readOnly={!ready}
            onChange={e => setText(titleText(doc), e.target.value)}
            onKeyDown={e => {
              if (e.key === 'Enter' || (e.key === 'ArrowDown' && !e.shiftKey)) {
                e.preventDefault()
                editor?.commands.focus('start')
              }
            }}
          />
        ) : (
          props.heading
        )}
        {props.titleAction}
      </div>
      {props.strip}
      <EditorContent editor={editor} className={`sheet-body mode-${mode}${ready ? '' : ' joining'}`} />
    </>
  )
}
