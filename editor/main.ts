import { parseDicom, summarize, toJSON, type DicomDict, type DicomNode, type DicomParse } from './dicom'

const el = (tag: string, cls?: string, text?: string): HTMLElement => {
  const d = document.createElement(tag)
  if (cls) d.className = cls
  if (text !== undefined) d.textContent = text
  return d
}

const styles = `
:root { color-scheme: dark; }
* { box-sizing: border-box; }
body {
  margin: 0; padding: 12px 14px;
  font-family: var(--vscode-font-family, system-ui, sans-serif);
  font-size: 13px; color: var(--vscode-foreground, #ccc);
  background: var(--vscode-editor-background, #1e1e1e);
  display: flex; flex-direction: column; gap: 10px;
}
h1 { font-size: 13px; font-weight: 600; margin: 0; opacity: .75; }
.summary { display: flex; flex-wrap: wrap; gap: 6px; }
.card {
  border: 1px solid var(--vscode-widget-border, #333); border-radius: 6px;
  padding: 6px 10px; min-width: 130px;
}
.card .k { font-size: 10px; text-transform: uppercase; letter-spacing: .5px; opacity: .6; }
.card .v { margin-top: 2px; font-size: 13px; word-break: break-word; }
.toolbar { display: flex; gap: 8px; align-items: center; }
.toolbar input {
  flex: 1; min-width: 0;
  background: var(--vscode-input-background, #2a2a2a);
  color: inherit; border: 1px solid var(--vscode-input-border, #3a3a3a);
  border-radius: 4px; padding: 5px 8px; font-size: 12px;
}
button {
  background: var(--vscode-button-background, #0a74cc); color: #fff;
  border: 0; border-radius: 4px; padding: 5px 10px; font-size: 12px; cursor: pointer;
  white-space: nowrap;
}
button.ghost { background: transparent; color: inherit; border: 1px solid var(--vscode-widget-border, #3a3a3a); }
.count { font-size: 11px; opacity: .6; white-space: nowrap; }
.warn {
  border: 1px solid #8a6d00; background: rgba(255, 204, 0, .08);
  color: #ffd54f; border-radius: 6px; padding: 6px 10px; font-size: 12px;
  display: flex; flex-direction: column; gap: 2px;
}
.error { color: #f48771; padding: 8px; }
.scroll { flex: 1; overflow: auto; border: 1px solid var(--vscode-widget-border, #333); border-radius: 6px; }
table { border-collapse: collapse; width: 100%; font-size: 12px; }
th {
  position: sticky; top: 0; background: var(--vscode-editor-background, #1e1e1e);
  text-align: left; padding: 4px 8px; font-weight: 600; opacity: .7;
  border-bottom: 1px solid var(--vscode-widget-border, #333);
}
td { padding: 3px 8px; border-bottom: 1px solid rgba(255,255,255,.04); vertical-align: top; }
tr:hover td { background: var(--vscode-list-hoverBackground, rgba(255,255,255,.05)); }
td.name { opacity: .85; }
td.vr { font-family: var(--vscode-editor-font-family, monospace); opacity: .7; }
td.value {
  font-family: var(--vscode-editor-font-family, monospace); font-size: 11px;
  white-space: nowrap; max-width: 0; overflow: hidden; text-overflow: ellipsis;
}
tr.expanded td.value { overflow: auto; white-space: pre-wrap; word-break: break-all; max-height: 220px; }
td.tag { font-family: var(--vscode-editor-font-family, monospace); white-space: nowrap; }
td.bytes { text-align: right; opacity: .6; white-space: nowrap; }
td.indent { white-space: pre; opacity: .5; font-family: var(--vscode-editor-font-family, monospace); }
.toggle { cursor: pointer; display: inline-block; width: 1em; user-select: none; }
td .retired { opacity: .45; font-size: 10px; }
tr.item-row td { background: rgba(255,255,255,.02); }
tr.item-row td.name { font-style: italic; opacity: .6; }
`

document.head.appendChild(Object.assign(document.createElement('style'), { textContent: styles }))
document.body.classList.add('dicom-md')

const host = document.body
const errHost = el('div', 'error')
host.append(errHost)

function fail(message: string): void {
  errHost.textContent = message
}

async function main(): Promise<void> {
  let content: ArrayBuffer
  try {
    if (!orca.document) throw new Error('orca.document is not available')
    const doc = await orca.document.get()
    if (doc.content.kind !== 'bytes') throw new Error('Expected raw file bytes')
    content = doc.content.bytes
  } catch (e) {
    fail(`Could not read the file bytes: ${String((e as Error).message ?? e)}`)
    return
  }

  // The full DICOM data dictionary, shipped with the plugin (editor/dictionary.json).
  let dict: DicomDict = {}
  try {
    dict = (await (await fetch('dictionary.json')).json()) as DicomDict
  } catch {
    // Fall back to unnamed tags rather than failing the view.
  }

  const p = parseDicom(content, dict)
  if (!p.ok) {
    fail(p.error ?? 'This file could not be parsed as DICOM.')
    if (p.warnings.length > 0) {
      for (const w of p.warnings) host.append(el('div', 'warn', w))
    }
    return
  }
  render(p)
}

function render(p: DicomParse): void {
  host.append(el('h1', undefined, 'DICOM Metadata'))

  const sum = el('div', 'summary')
  for (const row of summarize(p)) {
    const card = el('div', 'card')
    card.append(el('div', 'k', row.label), el('div', 'v', row.value))
    sum.append(card)
  }
  host.append(sum)

  if (p.warnings.length > 0) {
    const box = el('div', 'warn')
    box.append(el('div', undefined, 'Parse warnings'))
    for (const w of p.warnings) box.append(el('div', undefined, w))
    host.append(box)
  }

  const toolbar = el('div', 'toolbar')
  const filter = document.createElement('input')
  filter.placeholder = `Filter ${p.nodes.length} tags…`
  const copyBtn = document.createElement('button')
  copyBtn.textContent = 'Copy JSON'
  copyBtn.onclick = async () => {
    try {
      await navigator.clipboard.writeText(JSON.stringify(toJSON(p), null, 1))
      copyBtn.textContent = 'Copied'
    } catch {
      copyBtn.textContent = 'Copy failed'
    }
    setTimeout(() => (copyBtn.textContent = 'Copy JSON'), 1500)
  }
  const expandBtn = el('button', 'ghost', 'Expand all')
  const collapseBtn = el('button', 'ghost', 'Collapse all')
  const count = el('span', 'count')
  toolbar.append(filter, count, expandBtn, collapseBtn, copyBtn)
  host.append(toolbar)

  const scroll = el('div', 'scroll')
  const table = document.createElement('table')
  const thead = document.createElement('thead')
  thead.innerHTML =
    '<tr><th></th><th style="width:90px">Tag</th><th>Name</th><th style="width:60px">VR</th><th>Value</th><th style="width:80px">Bytes</th></tr>'
  const tbody = document.createElement('tbody')
  table.append(thead, tbody)
  scroll.append(table)
  host.append(scroll)

  const nodes = p.nodes
  // All nodes expanded by default (full structure).
  const collapsed = new Set<number>()

  const rows: HTMLTableRowElement[] = nodes.map(() => document.createElement('tr'))
  for (let i = 0; i < nodes.length; i++) {
    const n = nodes[i]
    const tr = rows[i]
    const indent = document.createElement('td')
    indent.className = 'indent'
    if (n.children.length > 0) {
      const t = document.createElement('span')
      t.className = 'toggle'
      t.textContent = '▾'
      t.onclick = () => {
        collapsed.has(i) ? collapsed.delete(i) : collapsed.add(i)
        t.textContent = collapsed.has(i) ? '▸' : '▾'
        refresh()
      }
      indent.append(t)
    }
    indent.textContent += '\u00a0'.repeat(n.depth)
    const tag = document.createElement('td')
    tag.className = 'tag'
    tag.textContent = n.tag
    const name = document.createElement('td')
    name.className = 'name'
    name.textContent = n.name || (n.name === 'Item' ? 'Item' : '(private or unknown)')
    if (n.retired) {
      name.append(Object.assign(document.createElement('span'), { className: 'retired', textContent: ' retired' }))
    }
    const vr = document.createElement('td')
    vr.className = 'vr'
    vr.textContent = n.vr
    const value = document.createElement('td')
    value.className = 'value'
    value.textContent = n.value
    value.title = n.value.length > 200 ? n.value.slice(0, 4000) : n.value
    value.onclick = () => value.classList.toggle('expanded')
    const bs = document.createElement('td')
    bs.className = 'bytes'
    bs.textContent = n.bytes < 0 ? 'undef' : String(n.bytes)
    if (n.name === 'Item') tr.className = 'item-row'
    tr.append(indent, tag, name, vr, value, bs)
    tbody.append(tr)
  }

  // Visibility: a row is shown when its whole ancestor chain is expanded and
  // (no filter, or it / an ancestor / a descendant matches the filter).
  const q = () => filter.value.trim().toLowerCase()
  const matches = (n: DicomNode, s: string): boolean =>
    s === '' || n.tag.toLowerCase().includes(s) || n.name.toLowerCase().includes(s) || n.vr.toLowerCase().includes(s) || n.value.toLowerCase().includes(s)

  function refresh(): void {
    const s = q()
    const hasBelow: boolean[] = new Array(nodes.length)
    for (let i = nodes.length - 1; i >= 0; i--) {
      const n = nodes[i]
      let m = matches(n, s)
      for (const c of n.children) if (hasBelow[c]) m = true
      hasBelow[i] = m
    }
    const ancMatch: boolean[] = new Array(nodes.length)
    const ancExpanded: boolean[] = new Array(nodes.length)
    for (let i = 0; i < nodes.length; i++) {
      const n = nodes[i]
      if (n.parent < 0) {
        ancMatch[i] = false
        ancExpanded[i] = true
      } else {
        ancMatch[i] = ancMatch[n.parent] || matches(nodes[n.parent], s)
        ancExpanded[i] = ancExpanded[n.parent] && !collapsed.has(n.parent)
      }
    }
    let shown = 0
    for (let i = 0; i < nodes.length; i++) {
      const vis = ancExpanded[i] && (s === '' || hasBelow[i] || ancMatch[i])
      rows[i].hidden = !vis
      if (vis) shown++
    }
    count.textContent = s === '' ? `${nodes.length} tags` : `${shown} of ${nodes.length} tags`
  }
  filter.addEventListener('input', refresh)
  expandBtn.onclick = () => {
    collapsed.clear()
    refresh()
  }
  collapseBtn.onclick = () => {
    for (const n of nodes) if (n.children.length > 0 && n.depth > 0) collapsed.add(nodes.indexOf(n))
    refresh()
  }
  refresh()
}

main().catch((e) => fail(`Unexpected error: ${String((e as Error).message ?? e)}`))
