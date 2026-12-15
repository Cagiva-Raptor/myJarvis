// rehype plugin: mark the "attention points" (Aandachtspunten) of a markdown
// message so the frontend can colour them yellow.
//
// Two cases:
//  1. A block that starts with "Aandachtspunten" (a label line, or a heading).
//     That block and the list right below it get the class. The colour stops
//     after that list, so text that comes later stays normal.
//  2. A single list item or paragraph that names the problem itself: it says
//     "aandachtspunt" ("dus dat is het belangrijkste aandachtspunt") or it
//     reports something that is offline ("pve2 is offline"). Only that item is
//     marked, not the whole list and not the blocks that follow it.
import type { Root, Element } from 'hast';

function textContent(node: any): string {
  if (!node) return '';
  if (node.type === 'text') return node.value ?? '';
  if (Array.isArray(node.children)) {
    return node.children.map(textContent).join('');
  }
  return '';
}

// Text of an element without the text of nested lists, so a parent list item
// is not marked just because a child item mentions the word.
function ownText(node: any): string {
  if (node.type === 'text') return node.value ?? '';
  if (!Array.isArray(node.children)) return '';
  return node.children
    .filter((c: any) => !(c.type === 'element' && (c.tagName === 'ul' || c.tagName === 'ol')))
    .map(ownText)
    .join('');
}

// A paragraph counts when it talks about an attention point.
const MENTION = /aandachtspunt/i;
// A list item also counts when it reports an offline node or service, because
// that is the attention point even when the sentence does not use the word.
const ITEM_MENTION = /aandachtspunt|\boffline\b/i;
const LABEL = /^aandachtspunt/i;

function addClass(node: Element, cls: string): void {
  const props = (node.properties = node.properties || {});
  const cur = props.className;
  if (Array.isArray(cur)) {
    if (!cur.includes(cls)) cur.push(cls);
  } else if (typeof cur === 'string') {
    if (!cur.split(/\s+/).includes(cls)) props.className = `${cur} ${cls}`.trim();
  } else {
    props.className = cls;
  }
}

// Mark the list items and paragraphs that name the attention point themselves.
function markMentions(node: Element): void {
  for (const child of node.children ?? []) {
    if (child.type !== 'element') continue;
    const el = child as Element;
    if (el.tagName === 'li') {
      if (ITEM_MENTION.test(ownText(el))) addClass(el, 'attention');
    } else if (el.tagName === 'p') {
      if (MENTION.test(ownText(el))) addClass(el, 'attention');
    }
    markMentions(el);
  }
}

export function rehypeAttention() {
  return (tree: Root) => {
    const children = tree.children;
    if (!Array.isArray(children)) return;
    let inSection = false;
    for (const node of children) {
      if (node.type !== 'element') continue;
      const el = node as Element;
      const text = textContent(el).trim();

      if (LABEL.test(text)) {
        // "Aandachtspunten:" starts the section; the list below belongs to it.
        addClass(el, 'attention');
        inSection = true;
        continue;
      }

      if (inSection) {
        if (el.tagName === 'ul' || el.tagName === 'ol') {
          addClass(el, 'attention');
        }
        // Whatever comes next (another paragraph, a heading, a table) ends the
        // section, so the colour never runs on to the rest of the message.
        inSection = false;
        continue;
      }

      if (el.tagName === 'ul' || el.tagName === 'ol' || el.tagName === 'p') {
        markMentions(el);
      }
    }
  };
}

export default rehypeAttention;
