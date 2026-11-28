import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { parseDicom, summarize, toJSON, type DicomDict, type DicomNode } from './dicom'

const dict: DicomDict = JSON.parse(readFileSync(new URL('./dictionary.json', import.meta.url), 'utf8'))

function u16le(x: number): number[] {
  return [x & 0xff, x >> 8 & 0xff]
}
function u32le(x: number): number[] {
  return [x & 0xff, (x >> 8) & 0xff, (x >> 16) & 0xff, (x >>> 24) & 0xff]
}
function text(s: string): number[] {
  const b = [...s.padEnd(s.length + (s.length % 2 === 0 ? 0 : 1), '\0')].map((c) => c.charCodeAt(0))
  return b
}
function wideVr(vr: string): boolean {
  return ['OB', 'OW', 'OF', 'OD', 'OL', 'OV', 'SQ', 'SL', 'UC', 'UR', 'UT', 'UL'].includes(vr)
}
function tagExplicit(g: number, e: number, vr: string, value: number[]): number[] {
  return [
    ...u16le(g),
    ...u16le(e),
    vr.charCodeAt(0),
    vr.charCodeAt(1),
    ...(wideVr(vr) ? u32le(value.length) : u16le(value.length)),
    ...value,
  ]
}
/** SQ with a definite length: the value is just the concatenation of the items. */
function sq(g: number, e: number, items: number[][]): number[] {
  return tagExplicit(
    g, e, 'SQ',
    items.flatMap((i) => [...u16le(0xfffe), ...u16le(0xe000), ...u32le(i.length), ...i])
  )
}
/**
 * SQ with an undefined length: 0xFFFFFFFF length, items in place, terminated by
 * a sequence delimitation item (FFFE,E0DD) with length 0.
 */
function sqUndefined(g: number, e: number, items: number[][]): number[] {
  const item = (i: number[]) => [...u16le(0xfffe), ...u16le(0xe000), ...u32le(i.length), ...i]
  return [
    ...u16le(g), ...u16le(e),
    'S'.charCodeAt(0), 'Q'.charCodeAt(0),
    ...u32le(0xffffffff),
    ...items.flatMap(item),
    ...u16le(0xfffe), ...u16le(0xe0dd), ...u32le(0),
  ]
}
function metaWith(tsUid: string, extra: number[] = [], strayBeforeLength = false): number[] {
  const after = [...extra]
  const ts = [...(tsUid.length % 2 === 0 ? tsUid : tsUid + '\u0000')].map((c) => c.charCodeAt(0))
  if (strayBeforeLength) {
    // (0002,0001) with the known writer quirk: VR, stray 0x0000, 4-byte length, value
    after.push(
      ...u16le(0x0002), ...u16le(0x0001),
      'O'.charCodeAt(0), 'B'.charCodeAt(0),
      ...u16le(0), ...u32le(0),
    )
  } else {
    after.push(...tagExplicit(0x0002, 0x0001, 'OB', [0, 0, 0, 0]))
  }
  const body = [...after, ...tagExplicit(0x0002, 0x0010, 'UI', ts)]
  return [...tagExplicit(0x0002, 0x0000, 'UL', u32le(body.length)), ...body]
}

function preamble(): number[] {
  return new Array(128).fill(0).concat('DICM'.split('').map((c) => c.charCodeAt(0)))
}
function toBuf(xs: number[]): ArrayBuffer {
  return new Uint8Array(xs).buffer
}
function find(nodes: DicomNode[], tag: string, parent = -1): DicomNode {
  const n = nodes.find((x) => x.tag === tag && x.parent === parent)
  assert.ok(n, `expected node ${tag} (parent ${parent})`)
  return n as DicomNode
}

test('parses an explicit VR little endian file with a nested sequence', () => {
  const sqBytes = sq(0x0070, 0x0001, [
    [...tagExplicit(0x0008, 0x0016, 'UI', text('1.2.840.10008.5.1.4.1.1.2')), ...tagExplicit(0x0028, 0x0002, 'US', u16le(1))],
  ])
  const main = [
    ...tagExplicit(0x0008, 0x0016, 'UI', text('1.2.840.10008.5.1.4.1.1.2')),
    ...tagExplicit(0x0008, 0x0060, 'CS', text('CT')),
    ...tagExplicit(0x0010, 0x0010, 'PN', text('Doe^John\\')),
    ...tagExplicit(0x0028, 0x0010, 'US', u16le(512)),
    ...tagExplicit(0x0028, 0x0011, 'US', u16le(512)),
    ...sqBytes,
  ]
  const bytes = [
    ...preamble(),
    ...metaWith('1.2.840.10008.1.2.1'),
    ...main,
  ]
  const p = parseDicom(toBuf(bytes), dict)
  assert.equal(p.ok, true, p.error)
  assert.equal(p.transferSyntax, '1.2.840.10008.1.2.1')
  assert.equal(p.transferSyntaxName, 'Explicit VR Little Endian')

  // Names and VRs come from the full dictionary.
  assert.equal(find(p.nodes, '(0010,0010)').name, "Patient's Name")
  assert.equal(find(p.nodes, '(0010,0010)').value, 'Doe^John\\')
  assert.equal(find(p.nodes, '(0010,0010)').vr, 'PN')
  assert.equal(find(p.nodes, '(0028,0010)').value, '512')

  // The sequence is fully expanded: SQ -> item -> its tags.
  const seq = find(p.nodes, '(0070,0001)')
  assert.equal(seq.name, 'Graphic Annotation Sequence')
  assert.equal(seq.vr, 'SQ')
  assert.equal(seq.value, '1 items')
  assert.equal(seq.children.length, 1)
  const item = p.nodes[seq.children[0]]
  assert.equal(item.tag, '(FFFE,E000)')
  assert.equal(item.name, 'Item')
  assert.equal(item.parent, p.nodes.indexOf(seq))
  assert.equal(item.children.length, 2)
  const sopItem = p.nodes[item.children[0]]
  assert.equal(sopItem.tag, '(0008,0016)')
  assert.equal(sopItem.parent, p.nodes.indexOf(item))
  assert.equal(sopItem.depth, 2)
  assert.equal(sopItem.value, '1.2.840.10008.5.1.4.1.1.2')

  // Subtrees are contiguous in the flat array, spans correct.
  assert.equal(seq.span, 3)
  assert.equal(p.nodes[seq.children[0]].span, 2)

  const sum = summarize(p)
  const label = (l: string) => sum.find((r) => r.label === l)?.value
  assert.equal(label('Modality'), 'CT')
  assert.equal(label("Patient's Name"), 'Doe^John\\')
  assert.equal(label('SOP Class'), 'CT')

  // Export is a nested tree with the sequence expanded.
  const json = toJSON(p) as { tags: Record<string, unknown>[] }
  const seqJson = json.tags.find((t) => t.tag === '(0070,0001)')
  assert.ok(seqJson, 'sequence tag missing from JSON export')
  assert.ok(Array.isArray(seqJson.items))
  assert.equal((seqJson.items as Record<string, unknown>[])[0].tag, '(FFFE,E000)')
})

test('parses implicit VR little endian main datasets', () => {
  const tagImplicit = (g: number, e: number, value: number[]): number[] => [
    ...u16le(g),
    ...u16le(e),
    ...u16le(value.length),
    ...value,
  ]
  const main = [
    ...tagImplicit(0x0008, 0x0016, text('1.2.840.10008.5.1.4.1.1.2')),
    ...tagImplicit(0x0008, 0x0060, text('CT')),
    ...tagImplicit(0x0010, 0x0010, text('Doe^John\\')),
    ...tagImplicit(0x0028, 0x0010, u16le(512)),
  ]
  const bytes = [
    ...preamble(),
    ...metaWith('1.2.840.10008.1.2'),
    ...main,
  ]
  const p = parseDicom(toBuf(bytes), dict)
  assert.equal(p.ok, true, p.error)
  assert.equal(p.warnings.filter((w) => w.includes('4-byte')).length, 0)
  assert.equal(find(p.nodes, '(0008,0060)').value, 'CT')
  assert.equal(find(p.nodes, '(0008,0060)').name, 'Modality')
  assert.equal(find(p.nodes, '(0010,0010)').value, 'Doe^John\\')
})

test('parses a raw dataset with no preamble', () => {
  const tagImplicit = (g: number, e: number, value: number[]): number[] => [
    ...u16le(g),
    ...u16le(e),
    ...u16le(value.length),
    ...value,
  ]
  const p = parseDicom(
    toBuf([
      ...tagImplicit(0x0010, 0x0010, text('X\\Y\\')),
      ...tagImplicit(0x0010, 0x0020, text('123')),
    ]),
    dict
  )
  assert.equal(p.ok, true, p.error)
  assert.equal(p.preamble, false)
  assert.equal(find(p.nodes, '(0010,0010)').value, 'X\\Y\\')
  assert.equal(p.warnings.some((w) => w.includes('implicit')), true)
})

test('recovers from a stray 2-byte field in the file meta', () => {
  const main = [
    ...u16le(0x0008),
    ...u16le(0x0060),
    ...u16le(2),
    ...text('CT'),
  ]
  const bytes = [...preamble(), ...metaWith('1.2.840.10008.1.2', [], true), ...main]
  const p = parseDicom(toBuf(bytes), dict)
  assert.equal(p.ok, true, p.error)
  assert.equal(p.transferSyntax, '1.2.840.10008.1.2')
  assert.equal(p.warnings.some((w) => w.includes('stray')), true)
  assert.equal(find(p.nodes, '(0008,0060)').value, 'CT')
})

// (0002,0000) UL storing a 2-byte value length (writer quirk), followed by a
// standard (0002,0001) and the transfer syntax, then an implicit main dataset.
test('recovers from a 2-byte group-length value in the file meta', () => {
  const ts = '1.2.840.10008.1.2'
  const tsBytes = [...ts].map((c) => c.charCodeAt(0))
  const obElem = [...u16le(0x0002), ...u16le(0x0001), 'O'.charCodeAt(0), 'B'.charCodeAt(0), ...u32le(4), 0, 0, 0, 0]
  const uiElem = [...u16le(0x0002), ...u16le(0x0010), 'U'.charCodeAt(0), 'I'.charCodeAt(0), ...u16le(tsBytes.length), ...tsBytes]
  const groupLen = obElem.length + uiElem.length
  const meta = [
    ...u16le(0x0002), ...u16le(0x0000), 'U'.charCodeAt(0), 'L'.charCodeAt(0),
    ...u16le(4), // 2-byte length where a 4-byte one is expected
    ...u32le(groupLen),
    ...obElem,
    ...uiElem,
  ]
  const main = [...u16le(0x0008), ...u16le(0x0060), ...u16le(2), ...text('CT')]
  const p = parseDicom(toBuf([...preamble(), ...meta, ...main]), dict)
  assert.equal(p.ok, true, p.error)
  assert.equal(p.transferSyntax, '1.2.840.10008.1.2')
  assert.equal(p.warnings.some((w) => w.includes('2-byte value length')), true)
  assert.equal(find(p.nodes, '(0002,0000)').value, String(groupLen))
  assert.equal(find(p.nodes, '(0008,0060)').value, 'CT')
})

test('detects implicit main datasets with 4-byte value lengths', () => {
  const tag4 = (g: number, e: number, value: number[]): number[] => [...u16le(g), ...u16le(e), ...u32le(value.length), ...value]
  const p = parseDicom(
    toBuf([
      ...tag4(0x0008, 0x0016, text('1.2.840.10008.5.1.4.1.1.2')),
      ...tag4(0x0010, 0x0010, text('A\\B\\')),
      ...tag4(0x0010, 0x0020, text('9')),
    ]),
    dict
  )
  assert.equal(p.ok, true, p.error)
  assert.equal(p.warnings.some((w) => w.includes('4-byte')), true)
  assert.equal(find(p.nodes, '(0010,0010)').value, 'A\\B\\')
  assert.equal(find(p.nodes, '(0010,0020)').value, '9')
})

test('parses an undefined-length sequence with a delimitation item', () => {
  const main = [
    ...sqUndefined(0x0040, 0x0100, [
      [...tagExplicit(0x0040, 0x0007, 'LO', text('ACME'))],
      [...tagExplicit(0x0040, 0x0007, 'LO', text('ACME-2'))],
    ]),
    ...tagExplicit(0x0010, 0x0010, 'PN', text('A\\B\\')),
  ]
  const p = parseDicom(toBuf([...preamble(), ...metaWith('1.2.840.10008.1.2.1'), ...main]), dict)
  assert.equal(p.ok, true, p.error)
  const seq = find(p.nodes, '(0040,0100)')
  assert.equal(seq.name, 'Scheduled Procedure Step Sequence')
  assert.equal(seq.value, '2 items')
  assert.equal(seq.children.length, 2)
  assert.ok(seq.bytes > 0)
  // The tag after the delimitation item is still reached.
  assert.equal(find(p.nodes, '(0010,0010)').value, 'A\\B\\')
  const item2 = p.nodes[seq.children[1]]
  assert.equal(p.nodes[item2.children[0]].value, 'ACME-2')
})

test('parses binary values fully (no truncation)', () => {
  const bin = new Array(1000).fill(0).map((_, i) => i & 0xff)
  const p = parseDicom(
    toBuf([
      ...metaWith('1.2.840.10008.1.2.1'),
      ...tagExplicit(0x7fe0, 0x0010, 'OW', bin),
    ]),
    dict
  )
  assert.equal(p.ok, true, p.error)
  const px = find(p.nodes, '(7fe0,0010)')
  assert.equal(px.bytes, 1000)
  assert.equal(px.value, `1000 bytes: ${bin.map((b) => b.toString(16).padStart(2, '0')).join('')}`)
})

test('rejects non-DICOM files', () => {
  const p = parseDicom(toBuf([72, 101, 108, 108, 111, 33]), dict)
  assert.equal(p.ok, false)
  assert.match(p.error ?? '', /No DICOM tags/)
})
