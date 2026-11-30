import { Extension, type Editor } from '@tiptap/react'
import { TaskItem } from '@tiptap/extension-list'
import { Fragment, type Node as PMNode, type Schema, type Slice } from '@tiptap/pm/model'
import { Plugin, PluginKey, TextSelection } from '@tiptap/pm/state'
import { canSplit } from '@tiptap/pm/transform'
import type { EditorView } from '@tiptap/pm/view'

/**
 * A checklist item: one line with its own checkbox, and optionally items nested under it. (Left
 * to itself an item takes any number of lines, and every line after the first shows without a
 * checkbox.) It has a grip on its left for dragging it about (see attachTaskDrag).
 */
export const DraggableTaskItem = TaskItem.extend({
  content: 'paragraph taskList*',
  addOptions() {
    // Marked, so the drag can find the items on screen (the plain node view leaves them unmarked).
    return { ...this.parent!(), HTMLAttributes: { 'data-type': 'taskItem' } }
  },
  addNodeView() {
    const make = this.parent?.()
    if (!make) return null
    return props => {
      const view = make(props)
      const li = view.dom as HTMLElement
      const box = li.querySelector<HTMLElement>(':scope > label')
      const grip = document.createElement('span')
      grip.className = 'task-grip'
      grip.contentEditable = 'false'
      grip.setAttribute('aria-hidden', 'true')
      li.prepend(grip)

      // Ticking an item just ticks it. Left to itself the item would put the cursor back in the
      // note as well, which on a phone brings up the keyboard (and scrolls to wherever the cursor
      // was) while someone is only running down the list ticking things off.
      box?.addEventListener('mousedown', e => e.preventDefault())
      li.addEventListener(
        'change',
        e => {
          const input = e.target as HTMLInputElement
          const { editor, getPos } = props
          // This item's own box (not one nested under it), while the note can be edited.
          if (input.parentElement !== box || !editor.isEditable || typeof getPos !== 'function') return
          e.stopPropagation()
          const pos = getPos()
          const node = typeof pos === 'number' ? editor.state.doc.nodeAt(pos) : null
          if (!node) return
          editor.view.dispatch(editor.state.tr.setNodeMarkup(pos!, undefined, { ...node.attrs, checked: input.checked }))
        },
        // Ahead of the item's own handler, which is on the box itself.
        true,
      )

      return {
        ...view,
        // The box is the item's to handle; the editor mustn't take a press on it as a click in the text.
        stopEvent: (e: Event) => Boolean(box && e.target instanceof Node && box.contains(e.target)),
        // The drag marks the item it's moving with a class. Left to itself, ProseMirror would take
        // that for an edit and redraw the item, replacing the grip mid-drag and losing the pointer.
        ignoreMutation: (m: { type: string; target?: Node; attributeName?: string | null }) =>
          m.type === 'attributes' && m.target === view.dom && m.attributeName === 'class',
      }
    }
  },
})

/** Where the cursor sits in a checklist line, if it's in one (with nothing selected). */
function cursorLine(editor: Editor) {
  const { selection } = editor.state
  const $from = selection.$from
  if (!selection.empty || $from.parent.type.name !== 'paragraph' || $from.node(-1)?.type.name !== 'taskItem') return null
  // doc > taskList > taskItem > paragraph: deeper than that, it's nested under another item.
  return { $from, nested: $from.depth > 3, blank: $from.parent.content.size === 0 }
}

/**
 * Pastes several lines (from anywhere but another checklist) as items of their own, side by side:
 * the first carries on the line being pasted into, and the rest of that line follows the last.
 * Left to itself, the editor would tuck every line after the first in under the item pasted into.
 */
function pasteLines(view: EditorView, event: ClipboardEvent, slice: Slice): boolean {
  const { schema } = view.state
  const { taskItem, paragraph, hardBreak } = schema.nodes
  // Items copied from a checklist go in as they are, ticks and nesting and all. (Anything else may
  // look like items by now too, as it's been read in the list's terms, so it's told by where it's from.)
  if (/data-type="?taskItem/.test(event.clipboardData?.getData('text/html') ?? '')) return false
  const lines: Fragment[] = []
  slice.content.descendants(n => {
    if (!n.isTextblock) return true
    let line: PMNode[] = []
    n.forEach(child => {
      if (child.type === hardBreak) {
        lines.push(Fragment.from(line))
        line = []
      } else {
        line.push(child)
      }
    })
    lines.push(Fragment.from(line))
    return false
  })
  if (lines.length < 2) return false

  const tr = view.state.tr.deleteSelection()
  const $at = tr.selection.$from
  if ($at.parent.type !== paragraph || $at.node(-1).type !== taskItem) return false
  const item = $at.node(-1)
  tr.insert($at.pos, lines[0])
  const cut = $at.pos + lines[0].size
  // What followed the cursor (and anything nested under the line) moves down to after the last line.
  const types = [{ type: taskItem, attrs: item.attrs }, { type: paragraph }]
  if (!canSplit(tr.doc, cut, 2, types)) return false
  tr.split(cut, 2, types)
  const middle = lines.slice(1, -1).map(l => taskItem.create({ checked: false }, paragraph.create(null, l)))
  // Just after the first part's item closes.
  tr.insert(cut + 2, middle)
  const last = cut + 2 + middle.reduce((size, n) => size + n.nodeSize, 0) + 2
  tr.insert(last, lines[lines.length - 1])
  tr.setSelection(TextSelection.create(tr.doc, last + lines[lines.length - 1].size)).scrollIntoView()
  view.dispatch(tr.setMeta('paste', true).setMeta('uiEvent', 'paste'))
  return true
}

/**
 * The keys in a checklist, so that every line stays an item with its own checkbox:
 * - Enter starts a new item (on an empty nested item, it steps out a level instead). Shift+Enter
 *   does the same, rather than breaking the line.
 * - Backspace at the start of an item un-nests it, or joins it onto the line above. Delete at the
 *   end of one joins the line below onto it.
 * - Tab and Shift+Tab nest and un-nest items, and never send the cursor out of the note.
 */
export const TaskKeys = Extension.create({
  name: 'taskKeys',
  // Ahead of the list item's own keys and the editor's defaults (but after #tags).
  priority: 150,
  addProseMirrorPlugins() {
    return [new Plugin({ key: new PluginKey('taskPaste'), props: { handlePaste: (view, event, slice) => pasteLines(view, event, slice) } })]
  },
  addKeyboardShortcuts() {
    const editor = this.editor

    const enter = () => {
      if (editor.state.selection.$from.node(-1)?.type.name !== 'taskItem') return false
      const line = cursorLine(editor)
      if (line?.blank && line.nested) return editor.commands.liftListItem('taskItem')
      if (editor.commands.splitListItem('taskItem')) return true
      // An empty line at the top level, which the list's own Enter leaves alone (it would end a
      // list in a text note); here it starts another item below.
      return editor.commands.command(({ tr, state }) => {
        const { taskItem, paragraph } = state.schema.nodes
        const types = [{ type: taskItem, attrs: { checked: false } }, { type: paragraph }]
        tr.deleteSelection()
        const pos = tr.selection.from
        if (!canSplit(tr.doc, pos, 2, types)) return false
        tr.split(pos, 2, types).scrollIntoView()
        return true
      })
    }

    const backspace = () => {
      const line = cursorLine(editor)
      if (!line || line.$from.parentOffset > 0) return false
      if (editor.commands.undoInputRule()) return true
      if (line.nested) return editor.commands.liftListItem('taskItem') || true
      if (editor.commands.joinTextblockBackward()) return true
      // The first line: if it's empty (and has nothing under it), let the next line take its place.
      const { $from } = line
      const item = $from.node(-1)
      if (line.blank && item.childCount === 1 && $from.node(-2).childCount > 1) {
        return editor.commands.command(({ tr }) => {
          const start = $from.before(-1)
          tr.delete(start, $from.after(-1))
          tr.setSelection(TextSelection.near(tr.doc.resolve(start)))
          return true
        })
      }
      // Nothing to join onto; don't let the editor's defaults rearrange the list instead.
      return true
    }

    const del = () => {
      const line = cursorLine(editor)
      if (!line || line.$from.parentOffset < line.$from.parent.content.size) return false
      return editor.commands.joinTextblockForward() || true
    }

    return {
      Enter: enter,
      'Shift-Enter': enter,
      'Mod-Enter': enter,
      Backspace: backspace,
      'Shift-Backspace': backspace,
      'Mod-Backspace': backspace,
      Delete: del,
      'Mod-Delete': del,
      Tab: () => editor.commands.sinkListItem('taskItem') || true,
      'Shift-Tab': () => editor.commands.liftListItem('taskItem') || true,
    }
  },
})

/** A checklist line as the drag sees it: the item, its own line, and how deeply it's nested. */
interface Line {
  depth: number
  item: PMNode
  line: PMNode
}

/** The checklist's items in reading order (the order they appear on screen). */
function linesOf(doc: PMNode): Line[] {
  const out: Line[] = []
  const walk = (list: PMNode, depth: number) =>
    list.forEach(item => {
      if (item.type.name !== 'taskItem' || !item.firstChild) return
      out.push({ depth, item, line: item.firstChild })
      item.forEach(child => {
        if (child.type.name === 'taskList') walk(child, depth + 1)
      })
    })
  doc.forEach(list => {
    if (list.type.name === 'taskList') walk(list, 0)
  })
  return out
}

/**
 * The other way round: one list from lines in reading order. Every line, and every item that
 * comes through unchanged, is the very node it was, so the shared document sees the items that
 * moved as moved, rather than every item in between as rewritten.
 */
function buildList(schema: Schema, lines: Line[]): PMNode {
  interface Branch {
    at: Line
    kids: Branch[]
  }
  const top: Branch[] = []
  const open: Branch[] = []
  for (const at of lines) {
    const branch = { at, kids: [] }
    while (open.length && open[open.length - 1].at.depth >= at.depth) open.pop()
    ;(open[open.length - 1]?.kids ?? top).push(branch)
    open.push(branch)
  }
  const { taskItem, taskList } = schema.nodes
  const toNode = ({ at, kids }: Branch): PMNode => {
    const nested = kids.map(toNode)
    const { item, line } = at
    const before = item.childCount === 2 ? item.child(1) : null
    const same = nested.length ? before?.childCount === nested.length && nested.every((n, i) => n === before.child(i)) : item.childCount === 1
    if (same) return item
    return taskItem.create(item.attrs, nested.length ? [line, taskList.create(null, nested)] : [line])
  }
  return taskList.create(null, top.map(toNode))
}

/** The row an item's checkbox sits on, without the items nested under it. */
const rowOf = (li: HTMLElement) => (li.querySelector(':scope > label') ?? li).getBoundingClientRect()

/**
 * The editor's element on screen, or null while it isn't mounted. (The editor is put on screen by
 * <EditorContent> after it's created, and taken off and put back during React's StrictMode checks;
 * until then, reaching for its view throws.)
 */
export function editorDom(editor: Editor): HTMLElement | null {
  if (editor.isDestroyed) return null
  try {
    return editor.view.dom as HTMLElement
  } catch {
    return null
  }
}

/** Runs `fn` with the editor's element once it's on screen (straight away if it already is). Returns a cancel function. */
export function whenMounted(editor: Editor, fn: (dom: HTMLElement) => void) {
  const dom = editorDom(editor)
  if (dom) {
    fn(dom)
    return () => {}
  }
  const onMount = () => {
    const el = editorDom(editor)
    if (el) fn(el)
  }
  editor.once('mount', onMount)
  return () => editor.off('mount', onMount)
}

/**
 * Dragging an item by its grip moves it, with the items nested under it: up and down to reorder,
 * left and right to un-nest and nest. A line shows where it will land. Works with a mouse, a pen
 * or a finger. Listens whenever the editor is on screen; returns a function that stops listening.
 */
export function attachTaskDrag(editor: Editor) {
  let attached: HTMLElement | null = null
  const attach = () => {
    detach()
    attached = editorDom(editor)
    attached?.addEventListener('pointerdown', onDown)
  }
  const detach = () => {
    attached?.removeEventListener('pointerdown', onDown)
    attached = null
  }

  const onDown = (e: PointerEvent) => {
    const dom = e.currentTarget as HTMLElement
    const grip = (e.target as HTMLElement).closest?.('.task-grip') as HTMLElement | null
    if (!grip || !editor.isEditable || e.button > 0) return
    const li = grip.closest('li[data-type="taskItem"]') as HTMLElement | null
    const els = [...dom.querySelectorAll<HTMLElement>('li[data-type="taskItem"]')]
    const flat = linesOf(editor.state.doc)
    const from = li ? els.indexOf(li) : -1
    // The screen and the document should list the same items; if not, leave well alone.
    if (from < 0 || flat.length !== els.length) return
    e.preventDefault()

    let end = from + 1
    while (end < flat.length && flat[end].depth > flat[from].depth) end++
    const moving = flat.slice(from, end)
    const rest = [...flat.slice(0, from), ...flat.slice(end)]
    const restEls = [...els.slice(0, from), ...els.slice(end)]
    const baseDepth = flat[from].depth
    const startDoc = editor.state.doc

    const body = dom.parentElement!
    const scroller = dom.closest('.sheet-scroll') as HTMLElement | null
    // Where the list starts and ends on screen (it can briefly be two lists; see ChecklistDoc).
    const lists = dom.querySelectorAll<HTMLElement>(':scope > ul[data-type="taskList"]')
    const first = lists[0]
    const last = lists[lists.length - 1]
    // How far one level of nesting sits in from the last.
    const indent = parseFloat(getComputedStyle(dom).fontSize) * 1.6
    const startX = e.clientX
    const line = document.createElement('div')
    line.className = 'task-drop'
    body.append(line)
    li!.classList.add('task-dragging')
    try {
      grip.setPointerCapture(e.pointerId)
    } catch {
      // The pointer is already gone (released before this ran); the drag simply won't follow it.
    }

    let target: { index: number; depth: number } | null = null

    const onMove = (ev: PointerEvent) => {
      // Near the top or bottom of the sheet, scroll it along.
      if (scroller) {
        const r = scroller.getBoundingClientRect()
        if (ev.clientY < r.top + 40) scroller.scrollTop -= 10
        else if (ev.clientY > r.bottom - 40) scroller.scrollTop += 10
      }
      let index = restEls.findIndex(el => {
        const r = rowOf(el)
        return ev.clientY < r.top + r.height / 2
      })
      if (index < 0) index = rest.length
      const prev = rest[index - 1]
      const next = rest[index]
      // As deep as one more than the item above, and no shallower than the one below needs.
      const max = prev ? prev.depth + 1 : 0
      const min = next ? Math.max(0, next.depth - 1) : 0
      const depth = Math.min(max, Math.max(min, baseDepth + Math.round((ev.clientX - startX) / indent)))
      target = { index, depth }

      const b = body.getBoundingClientRect()
      const y = next ? rowOf(restEls[index]).top : last.getBoundingClientRect().bottom
      const left = first.getBoundingClientRect().left - b.left + depth * indent
      line.style.top = `${y - b.top - 1}px`
      line.style.left = `${left}px`
      line.style.width = `${Math.max(40, b.width - left)}px`
    }

    const finish = (drop: boolean) => {
      grip.removeEventListener('pointermove', onMove)
      grip.removeEventListener('pointerup', onUp)
      grip.removeEventListener('pointercancel', onCancel)
      window.removeEventListener('keydown', onKey)
      line.remove()
      li!.classList.remove('task-dragging')
      if (!drop || !target) return
      if (target.index === from && target.depth === baseDepth) return
      const { state } = editor
      // A friend may have changed the list mid-drag. Lines they didn't touch are the same nodes as
      // before, so find what was picked up, and where it was dropped, in the list as it is now.
      const now = state.doc === startDoc ? flat : linesOf(state.doc)
      const at = (l: Line | undefined) => (l ? now.findIndex(n => n.line === l.line) : -1)
      const start = at(moving[0])
      if (start < 0) return
      let stop = start + 1
      while (stop < now.length && now[stop].depth > now[start].depth) stop++
      const lifted = now.slice(start, stop)
      const others = [...now.slice(0, start), ...now.slice(stop)]
      const anchor = rest[target.index]
      const index = anchor ? others.findIndex(n => n.line === anchor.line) : others.length
      if (index < 0) return
      const prev = others[index - 1]
      const next = others[index]
      const depth = Math.min(prev ? prev.depth + 1 : 0, Math.max(next ? next.depth - 1 : 0, target.depth))
      const delta = depth - now[start].depth
      const moved = lifted.map(m => ({ ...m, depth: m.depth + delta }))
      const lines = [...others.slice(0, index), ...moved, ...others.slice(index)]
      editor.view.dispatch(state.tr.replaceWith(0, state.doc.content.size, buildList(state.schema, lines)))
    }
    const onUp = () => finish(true)
    const onCancel = () => finish(false)
    const onKey = (ev: KeyboardEvent) => ev.key === 'Escape' && finish(false)

    grip.addEventListener('pointermove', onMove)
    grip.addEventListener('pointerup', onUp)
    grip.addEventListener('pointercancel', onCancel)
    window.addEventListener('keydown', onKey)
  }

  attach()
  editor.on('mount', attach)
  editor.on('unmount', detach)
  return () => {
    editor.off('mount', attach)
    editor.off('unmount', detach)
    detach()
  }
}
