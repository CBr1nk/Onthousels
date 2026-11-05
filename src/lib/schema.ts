import { getSchema, Node, type Extensions } from '@tiptap/react'
import type { Schema } from '@tiptap/pm/model'
import StarterKit from '@tiptap/starter-kit'
import { TaskList } from '@tiptap/extension-list'
import { DraggableTaskItem, TaskKeys } from './tasks'
import type { NoteMode } from './types'

/**
 * In checklist mode the whole note is a list. It takes more than one in a row (rather than
 * exactly one) because two people's copies can briefly bring one each; insisting on one would
 * leave the shared document unreadable, and the editor would stop syncing.
 */
const ChecklistDoc = Node.create({ name: 'doc', topNode: true, content: 'taskList+' })

const sharedKit = { heading: false, code: false, codeBlock: false, blockquote: false, horizontalRule: false, link: false } as const

/** What a note's body is made of, without the extras that only matter while typing. */
export function bodyExtensions(mode: NoteMode, collaborative = false): Extensions {
  // Edits go through the shared document, which keeps its own undo history.
  const kit = { ...sharedKit, ...(collaborative && { undoRedo: false as const }) }
  if (mode === 'text') return [StarterKit.configure(kit)]
  return [
    StarterKit.configure({
      ...kit,
      document: false,
      trailingNode: false,
      bulletList: false,
      orderedList: false,
      listItem: false,
      listKeymap: false,
    }),
    ChecklistDoc,
    TaskList,
    DraggableTaskItem.configure({ nested: true }),
    TaskKeys,
  ]
}

const schemas = new Map<NoteMode, Schema>()

/** The schema a note's body is kept in, in either mode. */
export function schemaFor(mode: NoteMode): Schema {
  let schema = schemas.get(mode)
  if (!schema) schemas.set(mode, (schema = getSchema(bodyExtensions(mode))))
  return schema
}
