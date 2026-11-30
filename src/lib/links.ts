import { Extension } from '@tiptap/react'
import type { Node as PMNode } from '@tiptap/pm/model'
import { Plugin, PluginKey } from '@tiptap/pm/state'
import { Decoration, DecorationSet } from '@tiptap/pm/view'

/** A web address in running text: with its scheme, or starting "www.". */
const URL_RE = /\b(?:https?:\/\/|www\.)[^\s<>"'￼]+/gi

export interface Found {
  start: number
  end: number
  href: string
}

/**
 * The web addresses in a piece of text. Punctuation that ends a sentence is left off the end, and
 * so is a closing bracket the address didn't open ("(see example.com/a)").
 */
export function findUrls(text: string): Found[] {
  const out: Found[] = []
  for (const m of text.matchAll(URL_RE)) {
    let url = m[0]
    for (;;) {
      const last = url[url.length - 1]
      if (/[.,;:!?'"*_]/.test(last)) url = url.slice(0, -1)
      else if (last === ')' && count(url, '(') < count(url, ')')) url = url.slice(0, -1)
      else if (last === ']' && count(url, '[') < count(url, ']')) url = url.slice(0, -1)
      else break
    }
    // A scheme with no host after it, or "www." with no domain after it.
    if (!/^(?:https?:\/\/\w|www\.[^./]+\.\w)/i.test(url)) continue
    const start = m.index!
    out.push({ start, end: start + url.length, href: /^www\./i.test(url) ? `https://${url}` : url })
  }
  return out
}

const count = (s: string, ch: string) => s.split(ch).length - 1

/** Opens an address in a new tab (or the phone's browser), away from the note. */
export function openUrl(href: string) {
  window.open(href, '_blank', 'noopener,noreferrer')
}

function decorate(doc: PMNode): DecorationSet {
  const decorations: Decoration[] = []
  doc.descendants((node, pos) => {
    if (!node.isTextblock) return true
    // One character per position: every inline node that isn't text (a line break) stands as one.
    const text = node.textBetween(0, node.content.size, undefined, '￼')
    for (const { start, end, href } of findUrls(text)) {
      decorations.push(
        Decoration.inline(pos + 1 + start, pos + 1 + end, {
          nodeName: 'a',
          href,
          class: 'autolink',
          target: '_blank',
          rel: 'noopener noreferrer',
        }),
      )
    }
    return false
  })
  return DecorationSet.create(doc, decorations)
}

const linkAt = (e: Event) => (e.target as HTMLElement | null)?.closest?.('a.autolink') as HTMLAnchorElement | null

/**
 * Web addresses in a note show as links, and open when clicked or tapped. They're drawn over the
 * text rather than kept in it, so the note itself stays plain text: nothing new to save or seal,
 * and addresses already in older notes light up too.
 */
export const AutoLinks = Extension.create({
  name: 'autoLinks',
  addProseMirrorPlugins() {
    const cache = new WeakMap<PMNode, DecorationSet>()
    return [
      new Plugin({
        key: new PluginKey('autoLinks'),
        props: {
          decorations: state => {
            let set = cache.get(state.doc)
            if (!set) cache.set(state.doc, (set = decorate(state.doc)))
            return set
          },
          handleDOMEvents: {
            // Pressing on a link doesn't put the cursor there (or bring up a phone's keyboard)...
            mousedown: (_, e) => {
              if (e.button !== 0 || !linkAt(e)) return false
              e.preventDefault()
              return true
            },
            // ...it opens it.
            click: (_, e) => {
              const link = linkAt(e)
              if (!link || e.button !== 0) return false
              e.preventDefault()
              openUrl(link.href)
              return true
            },
          },
        },
      }),
    ]
  },
})
