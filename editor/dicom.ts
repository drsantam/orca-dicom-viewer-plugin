/**
 * DICOM file parser: reads the metadata structure of a DICOM file from its raw
 * bytes and returns the complete tag tree — sequences included, recursively,
 * with no truncation of values.
 *
 * Encoding support:
 * - file meta dataset (always explicit VR little endian), including two
 *   known non-conformances where long-VR value lengths are stored wrong: a
 *   stray 2-byte field before the 4-byte length, or a 2-byte length where a
 *   4-byte one is expected (both auto-detected by checking that the value
 *   end still aligns with the next group-0002 element);
 * - main dataset in implicit VR little endian, explicit VR little endian or
 *   explicit VR big endian;
 * - the non-conformance where the main dataset is declared implicit VR but
 *   stores 4-byte value lengths (auto-detected by probing the first elements).
 *
 * Tag names and the VR of tags without explicit VR codes come from
 * `dictionary.json` (the standard DICOM data dictionary, including retired
 * tags). Unknown (e.g. private) tags are still parsed and shown by hex tag.
 *
 * No dependencies, no DOM: runs in the Orca editor frame and in Node tests.
 */

/** dictionary.json: key "gggg,eell" → [vr, name, retired?] */
export type DicomDict = Record<string, [string, string, 1?]>

export type DicomNode = {
  /** "(group,element)" in hex, e.g. "(0010,0010)". */
  tag: string
  /** Stored (or looked-up) VR; '' when unknown. */
  vr: string
  /** Name from the data dictionary; '' for unknown/private tags. */
  name: string
  /** The tag is retired (no longer part of the current standard). */
  retired: boolean
  /** Full value: text, all numbers, item count, or hex of binary data. */
  value: string
  /** Value length in bytes; -1 when undefined. */
  bytes: number
  /** 0 = main dataset tag; +1 per sequence item level. */
  depth: number
  /** Index of the parent node, -1 for main-dataset tags. */
  parent: number
  /** Direct children (sequence items for SQ tags, the item's tags for items). */
  children: number[]
  /**
   * Number of nodes following this one in the flat array that belong to its
   * subtree. Filled after parsing.
   */
  span: number
}

export type DicomParse = {
  ok: boolean
  error?: string
  /** True when the 128-byte preamble + "DICM" was found. */
  preamble: boolean
  /** The transfer syntax UID from the file meta, or null. */
  transferSyntax: string | null
  /** Human name of the transfer syntax, best effort. */
  transferSyntaxName: string | null
  /** Every parsed node, in document order (a subtree is contiguous). */
  nodes: DicomNode[]
  warnings: string[]
}

const UNSPECIFIED = 0xffffffff
const MAX_DEPTH = 100

const TRANSFER_SYNTAX_NAMES: Record<string, string> = {
  '1.2.840.10008.1.2': 'Implicit VR Little Endian',
  '1.2.840.10008.1.2.1': 'Explicit VR Little Endian',
  '1.2.840.10008.1.2.1.99': 'Deflated Explicit VR Little Endian',
  '1.2.840.10008.1.2.2': 'Explicit VR Big Endian',
  '1.2.840.10008.1.2.4.50': 'JPEG Baseline (Lossy, 8+12 bit YBr/CGRed)',
  '1.2.840.10008.1.2.4.51': 'JPEG Lossless, Non-Hierarchical',
  '1.2.840.10008.1.2.4.91': 'JPEG Lossless, Non-Hierarchical, First-Order Prediction',
  '1.2.840.10008.1.2.4.201': 'JPEG Lossy (Baseline)',
  '1.2.840.10008.1.2.4.70': 'JPEG-LS Lossy (Near-Lossless)',
  '1.2.840.10008.1.2.4.80': 'JPEG 2000 Lossless',
  '1.2.840.10008.1.2.4.90': 'JPEG 2000 Lossy',
}

const SOP_CLASS_NAMES: Record<string, string> = {
  '1.2.840.10008.5.1.4.1.1.1': 'X-Ray Angiographic',
  '1.2.840.10008.5.1.4.1.1.2': 'CT',
  '1.2.840.10008.5.1.4.1.1.3': 'X-Ray Radiographic',
  '1.2.840.10008.5.1.4.1.1.4': 'MR',
  '1.2.840.10008.5.1.4.1.1.5': 'Nuclear Medicine',
  '1.2.840.10008.5.1.4.1.1.6': 'US',
  '1.2.840.10008.5.1.4.1.1.7': 'VF',
  '1.2.840.10008.5.1.4.1.1.12.1': 'Secondary Capture',
  '1.2.840.10008.5.1.4.1.1.20.1': 'RT Dose',
  '1.2.840.10008.5.1.4.1.1.128': 'PET',
}

const TEXT_VRS = new Set([
  'AE', 'AS', 'CS', 'DA', 'DT', 'DS', 'IS', 'LT', 'LO', 'PN',
  'SH', 'ST', 'TM', 'UC', 'UI', 'UR', 'UT',
])

const NUMERIC_VRS: Record<string, { size: number; signed: boolean }> = {
  US: { size: 2, signed: false },
  SS: { size: 2, signed: true },
  SL: { size: 4, signed: true },
  UL: { size: 4, signed: false },
}

/** Value length width (bytes) for an explicit-VR element from its VR code. */
function explicitWidth(vr: string): number {
  switch (vr) {
    case 'OB':
    case 'OW':
    case 'OF':
    case 'SQ':
    case 'UC':
    case 'UR':
    case 'UT':
    case 'AT':
    case 'FL':
    case 'FD':
    case 'OD':
    case 'OL':
    case 'OV':
    case 'UV':
    case 'SL':
    case 'UL':
    case 'OB or OW':
    case 'UC or UI':
    case 'UL or UV':
    case 'SL or OL':
    case 'FL or OD':
      return 4
    default:
      return 2
  }
}

function keyOf(g: number, e: number): string {
  return `${g.toString(16).padStart(4, '0')},${e.toString(16).padStart(4, '0')}`
}

function hexChunk(bytes: Uint8Array, from: number, to: number): string {
  let out = ''
  for (let i = from; i < to; i++) out += bytes[i].toString(16).padStart(2, '0')
  return out
}

function hexOf(bytes: Uint8Array, start: number, end: number): string {
  // Space-separated for small values, plain for large ones (e.g. pixel data).
  if (end - start <= 256) {
    return hexChunk(bytes, start, end).replace(/(.{2})(?!$)/g, '$1 ')
  }
  const chunk = 8192
  const sub = bytes.subarray(start, end)
  let s = ''
  for (let i = 0; i < sub.length; i += chunk) {
    s += hexChunk(sub, i, Math.min(i + chunk, sub.length))
  }
  return s
}

function textOf(bytes: Uint8Array, start: number, end: number): string {
  // DICOM text is ASCII or UTF-8; decode byte-wise (Latin-1) and drop NUL
  // padding — the common case for metadata.
  let s = ''
  for (let i = start; i < end; i++) {
    const b = bytes[i]
    s += b === 0 ? '' : String.fromCharCode(b)
  }
  return s.trim()
}

type Reader = {
  bytes: Uint8Array
  view: DataView
  bigEndian: boolean
  u16: (p: number) => number
  u32: (p: number) => number
}

function makeReader(bytes: Uint8Array, bigEndian: boolean): Reader {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  return {
    bytes,
    view,
    bigEndian,
    u16: (p) => view.getUint16(p, !bigEndian),
    u32: (p) => view.getUint32(p, !bigEndian),
  }
}

type Ctx = {
  r: Reader
  dict: DicomDict
  implicit: boolean
  lenBytes: number
  warn: (m: string) => void
  nodes: DicomNode[]
}

type Flags = { malformedAt: number | null; fatal: boolean; depthExceeded: boolean }

function lookup(c: Ctx, key: string): { vr: string; name: string; retired: boolean } {
  const entry = c.dict[key]
  return entry ? { vr: entry[0], name: entry[1], retired: entry[2] === 1 } : { vr: '', name: '', retired: false }
}

function fmtNumeric(r: Reader, vr: string, start: number, end: number): string {
  const spec = NUMERIC_VRS[vr]
  if (!spec) return hexOf(r.bytes, start, end)
  const nums: string[] = []
  for (let q = start; q + spec.size <= end; q += spec.size) {
    nums.push(
      spec.size === 2
        ? String(spec.signed ? r.view.getInt16(q, !r.bigEndian) : r.u16(q))
        : String(spec.signed ? r.view.getInt32(q, !r.bigEndian) : r.u32(q))
    )
  }
  if (nums.length === 0) return `invalid ${vr} value, ${end - start} bytes`
  return nums.join(', ')
}

function valueOf(r: Reader, vr: string, valueStart: number, valueEnd: number): string {
  const len = valueEnd - valueStart
  if (TEXT_VRS.has(vr)) return textOf(r.bytes, valueStart, valueEnd)
  if (NUMERIC_VRS[vr] || vr === 'US or SS') {
    return fmtNumeric(r, vr === 'US or SS' ? 'US' : vr, valueStart, valueEnd)
  }
  switch (vr) {
    case 'FL':
      return String(r.view.getFloat32(valueStart, !r.bigEndian))
    case 'FD':
      return String(r.view.getFloat64(valueStart, !r.bigEndian))
    case 'AT': {
      const out: string[] = []
      for (let q = valueStart; q + 4 <= valueEnd; q += 4) {
        out.push(`(${r.u16(q).toString(16).padStart(4, '0')},${r.u16(q + 2).toString(16).padStart(4, '0')})`)
      }
      return out.join(', ')
    }
    case 'OV':
    case 'UV': {
      const count = len >= 2 ? r.u16(valueStart) : 0
      return `octet vector, ${count} values: ${hexOf(r.bytes, valueStart + 2, valueEnd)}`
    }
    default:
      // OB, OW, OF, OD, OL, unknown VRs: show the bytes.
      return `${len} bytes: ${hexOf(r.bytes, valueStart, valueEnd)}`
  }
}

/**
 * Heuristic: can `count` consecutive elements be read from `start` with the
 * given length width, staying in range?
 */
function looksLikeDataset(r: Reader, start: number, end: number, lenBytes: number, count: number): boolean {
  let p = start
  for (let i = 0; i < count; i++) {
    if (p + 4 > end) return false // the walk must read all `count` elements fully
    const g = r.u16(p)
    const e = r.u16(p + 2)
    p += 4
    if (g === 0xfffe || (g & 1) === 1 || g > 0xfff8) return false
    if (p + lenBytes > end) return false
    const len = lenBytes === 4 ? r.u32(p) : r.u16(p)
    if (p + lenBytes + len > end) return false
    p += lenBytes + len
  }
  return true
}

/** Heuristic: can `count` consecutive elements be read as explicit VR? */
function looksLikeExplicit(r: Reader, start: number, end: number, count: number): boolean {
  let p = start
  for (let i = 0; i < count; i++) {
    if (p + 4 > end) return false
    const g = r.u16(p)
    const e = r.u16(p + 2)
    p += 4
    if (g === 0xfffe || (g & 1) === 1 || g > 0xfff8) return false
    if (p + 2 > end) return false
    const v1 = r.bytes[p]
    const v2 = r.bytes[p + 1]
    // VR codes are two uppercase ASCII letters.
    if (v1 < 0x41 || v1 > 0x5a || v2 < 0x41 || v2 > 0x5a) return false
    const vr = String.fromCharCode(v1) + String.fromCharCode(v2)
    p += 2
    const wide = explicitWidth(vr) === 4
    if (p + (wide ? 4 : 2) > end) return false
    const len = wide ? r.u32(p) : r.u16(p)
    p += wide ? 4 : 2
    if (p + len > end) return false
    p += len
  }
  return true
}

/**
 * Parse the elements of one dataset, appending nodes (with their sequence
 * subtrees) to ctx.nodes. Returns the byte offset where the walk stopped.
 */
function parseDataset(c: Ctx, start: number, end: number, depth: number, parent: number, flags: Flags): number {
  const { r } = c
  const nodes = c.nodes
  let p = start
  let guard = 0
  while (p + 4 <= end && !flags.fatal && guard++ < 400000) {
    const g = r.u16(p)
    const e = r.u16(p + 2)
    p += 4
    if (g === 0xfffe) break // delimitation at dataset level: malformed
    if ((g & 1) === 1 || g > 0xfff8) {
      flags.malformedAt = p - 4
      break
    }
    const key = keyOf(g, e).toLowerCase()
    const info = lookup(c, key)
    let vr = ''
    let len = 0
    if (c.implicit) {
      if (p + c.lenBytes > end) break
      len = c.lenBytes === 4 ? r.u32(p) : r.u16(p)
      p += c.lenBytes
      vr = info.vr.startsWith('SQ') ? 'SQ' : info.vr
    } else {
      if (p + 2 > end) break
      vr = String.fromCharCode(r.bytes[p]) + String.fromCharCode(r.bytes[p + 1])
      p += 2
      const wide = explicitWidth(vr) === 4
      if (p + (wide ? 4 : 2) > end) break
      len = wide ? r.u32(p) : r.u16(p)
      p += wide ? 4 : 2
    }
    if (depth >= MAX_DEPTH) {
      flags.depthExceeded = true
      c.warn(`Sequence nesting deeper than ${MAX_DEPTH} levels; stopping the walk.`)
      flags.fatal = true
      break
    }
    if (len === UNSPECIFIED) {
      if (vr !== 'SQ') {
        flags.fatal = true
        c.warn(`Tag (${key}) has an undefined length outside a sequence; stopping.`)
        break
      }
      // Sequence with undefined length: items follow in place, terminated by a
      // sequence delimitation item.
      const idx = nodes.length
      nodes.push({
        tag: `(${key})`,
        vr: 'SQ',
        name: info.name,
        retired: info.retired,
        value: '',
        bytes: -1,
        depth,
        parent,
        children: [],
        span: 0,
      })
      const seqStart = p
      p = parseSequence(c, p, UNSPECIFIED, depth + 1, idx, flags)
      nodes[idx].bytes = p - seqStart
      nodes[idx].value = `${nodes[idx].children.length} items`
      continue
    }
    const valueStart = p
    const valueEnd = valueStart + len
    if (valueEnd > end) {
      c.warn(`Tag (${key}) extends past the end of the file; the file is truncated.`)
      break
    }
    p = valueEnd
    const idx = nodes.length
    const node: DicomNode = {
      tag: `(${key})`,
      vr: vr || info.vr,
      name: info.name,
      retired: info.retired,
      value: '',
      bytes: len,
      depth,
      parent,
      children: [],
      span: 0,
    }
    nodes.push(node)
    if (parent >= 0) nodes[parent].children.push(idx)
    if (vr === 'SQ') {
      node.vr = 'SQ'
      parseSequence(c, valueStart, len, depth + 1, idx, flags)
      node.value = `${node.children.length} items`
    } else {
      node.value = valueOf(r, vr || info.vr, valueStart, valueEnd)
    }
  }
  if (p + 4 < end && !flags.fatal) {
    flags.malformedAt = flags.malformedAt ?? p - 4
    c.warn('Stopped where the bytes are no longer a valid tag (possibly compressed pixel data).')
  }
  return p
}

/**
 * Parse the items of a sequence whose value starts at `start` (length
 * UNSPECIFIED when terminated by a delimitation item). Item nodes are appended
 * to ctx.nodes as children of `seqIndex`. Returns the byte offset after the
 * last item.
 */
function parseSequence(c: Ctx, start: number, length: number, depth: number, seqIndex: number, flags: Flags): number {
  const { r } = c
  const nodes = c.nodes
  const end = length === UNSPECIFIED ? r.bytes.length : start + length
  let p = start
  let guard = 0
  while (p + 8 <= end && !flags.fatal && guard++ < 200000) {
    const g = r.u16(p)
    const e = r.u16(p + 2)
    if (g !== 0xfffe) break
    const len = r.u32(p + 4)
    const itemHeaderEnd = p + 8
    if (e === 0xfffe) {
      // item delimitation item
      p = itemHeaderEnd
      continue
    }
    if (e & 1) {
      // sequence delimitation item
      p = itemHeaderEnd
      break
    }
    // an item
    const itemIdx = nodes.length
    const item: DicomNode = {
      tag: '(FFFE,E000)',
      vr: '',
      name: 'Item',
      retired: false,
      value: len === UNSPECIFIED ? '' : `${len} bytes`,
      bytes: len,
      depth,
      parent: seqIndex,
      children: [],
      span: 0,
    }
    nodes.push(item)
    nodes[seqIndex].children.push(itemIdx)
    if (len !== UNSPECIFIED) {
      parseDataset(c, itemHeaderEnd, itemHeaderEnd + len, depth + 1, itemIdx, flags)
      p = itemHeaderEnd + len
    }
  }
  return p
}

/** Fill node.span: how many later nodes in the flat array belong to the subtree. */
function fillSpans(nodes: DicomNode[]): void {
  for (let i = nodes.length - 1; i >= 0; i--) {
    const n = nodes[i]
    n.span = 0
    for (const child of n.children) n.span += 1 + nodes[child].span
  }
}

/** Parse a DICOM file from its raw bytes. */
export function parseDicom(buf: ArrayBuffer, dict: DicomDict = {}): DicomParse {
  const bytes = new Uint8Array(buf)
  const result: DicomParse = {
    ok: false,
    preamble: false,
    transferSyntax: null,
    transferSyntaxName: null,
    nodes: [],
    warnings: [],
  }
  const warn = (m: string) => {
    if (result.warnings.length < 10) result.warnings.push(m)
  }
  const dictOnly: Ctx = {
    r: makeReader(bytes, false),
    dict,
    implicit: false,
    lenBytes: 2,
    warn,
    nodes: [],
  }

  let pos = 0
  if (bytes.length >= 132) {
    let dicm = true
    for (let i = 128; i < 132; i++) {
      if (bytes[i] !== 'DICM'.charCodeAt(i - 128)) dicm = false
    }
    if (dicm) {
      result.preamble = true
      pos = 132
    } else {
      warn('No "DICM" preamble; assuming a raw dataset.')
    }
  } else {
    warn('File is shorter than a DICOM preamble; assuming a raw dataset.')
  }

  const r = makeReader(bytes, false)
  // File meta is always explicit VR little endian and contains only group 0002;
  // walk it separately so the main dataset keeps its own encoding.
  let mainStart = pos
  {
    let p = pos
    let metaEnd = bytes.length
    let guard = 0
    while (p + 4 <= metaEnd && guard++ < 2000) {
      const g = r.u16(p)
      const e = r.u16(p + 2)
      if (g !== 0x0002) break
      p += 4
      if (p + 2 > metaEnd) break
      const vr = String.fromCharCode(r.bytes[p]) + String.fromCharCode(r.bytes[p + 1])
      p += 2
      const wide = explicitWidth(vr) === 4
      const lenStart = p
      let len: number
      if (wide) {
        // Long-VR value lengths in the file meta are non-conformant in some
        // writers. Try, in order: the standard 4-byte length; a 2-byte
        // length; and a 4-byte length preceded by a stray 2-byte field.
        const cands: { l: number; h: number; q: string | null }[] = [
          { l: r.u32(lenStart), h: 4, q: null },
          { l: r.u16(lenStart), h: 2, q: 'stores a 2-byte value length' },
          { l: r.u32(lenStart + 2), h: 6, q: 'has a stray 2-byte field before its value length' },
        ]
        // Generic check: the bytes after the value look like the next element
        // (a valid tag whose VR field holds two letters).
        const plausibleNext = (at: number): boolean => {
          if (at >= metaEnd) return true
          if (at + 6 > metaEnd) return false
          const g = r.u16(at)
          if (g === 0xfffe || (g & 1) === 1 || g > 0xfff8) return false
          const alpha = (x: number) => (x >= 0x41 && x <= 0x5a) || (x >= 0x61 && x <= 0x7a)
          return alpha(r.bytes[at + 4]) && alpha(r.bytes[at + 5])
        }
        // For the group length tag the candidate validates itself: its value
        // declares where the meta ends, which must fit the file and be
        // followed by the start of the main dataset (a non-0002 group).
        const plausibleGroupLength = (end: number, h: number): boolean => {
          if (end + 4 > bytes.length) return false
          const gl = r.u32(lenStart + h)
          if (gl === UNSPECIFIED || gl > 200000 || end + gl > bytes.length) return false
          if (end + gl >= metaEnd) return true
          const g2 = r.u16(end + gl)
          return g2 !== 0x0002 && g2 !== 0xfffe && (g2 & 1) === 0 && g2 <= 0xfff8
        }
        const fits = (c: { l: number; h: number }): boolean =>
          (c.h === 2 ? c.l !== 0xffff : c.l !== UNSPECIFIED) && lenStart + c.h + c.l <= metaEnd
        // A numeric VR's value is a small multiple of its unit size.
        const numericSize: number | null =
          vr === 'US' || vr === 'SS' ? 2
          : vr === 'FL' || vr === 'SL' || vr === 'UL' ? 4
          : vr === 'FD' ? 8
          : null
        const sizeOk = (l: number): boolean =>
          numericSize === null || (l > 0 && l % numericSize === 0 && l <= numericSize * 8)
        let ok: { l: number; h: number; q: string | null } | null = null
        for (const c of cands) {
          if (!fits(c) || !sizeOk(c.l)) continue
          if (e === 0 ? plausibleGroupLength(lenStart + c.h + c.l, c.h) : plausibleNext(lenStart + c.h + c.l)) {
            ok = c
            break
          }
        }
        if (ok === null && e === 0) {
          // No candidate self-validates; fall back to the generic check.
          for (const c of cands) {
            if (!fits(c) || !sizeOk(c.l)) continue
            if (plausibleNext(lenStart + c.h + c.l)) {
              ok = c
              break
            }
          }
        }
        if (ok === null) break
        if (ok.q) warn(`Non-conformant file meta: (0002,${e.toString(16).padStart(4, '0')}) ${ok.q}.`)
        len = ok.l
        p = lenStart + ok.h
      } else {
        len = r.u16(p)
        p += 2
      }
      if (len === UNSPECIFIED || p + len > metaEnd) break
      const valueStart = p
      p += len
      if (g === 0x0002 && e === 0x0000 && len === 4) {
        const metaLen = r.u32(valueStart)
        // The group length counts the bytes after the value of (0002,0000),
        // i.e. from p onward.
        if (metaLen !== UNSPECIFIED && p + metaLen <= bytes.length) metaEnd = p + metaLen
      }
      const key = keyOf(g, e).toLowerCase()
      const info = lookup(dictOnly, key)
      const binaryVr = vr === 'OB' || vr === 'OW' || vr === 'OF' || vr === 'OD' || vr === 'OL'
      result.nodes.push({
        tag: `(${key})`,
        vr,
        name: info.name,
        retired: info.retired,
        value: binaryVr ? `${len} bytes` : valueOf(r, vr, valueStart, p),
        bytes: len,
        depth: 0,
        parent: -1,
        children: [],
        span: 0,
      })
    }
    mainStart = p
  }

  const tsNode = result.nodes.find((n) => n.tag === '(0002,0010)')
  if (tsNode && tsNode.value) {
    result.transferSyntax = tsNode.value
    result.transferSyntaxName = TRANSFER_SYNTAX_NAMES[result.transferSyntax] ?? null
  }

  const implicit = result.transferSyntax === '1.2.840.10008.1.2'
  const bigEndian = result.transferSyntax === '1.2.840.10008.1.2.2'
  if (result.transferSyntax && !implicit && !bigEndian && !result.transferSyntaxName) {
    warn(`Transfer syntax ${result.transferSyntax} is not recognised; assuming explicit VR little endian for the main dataset.`)
  }

  // No preamble and no meta tags: a raw dataset may be implicit or explicit VR.
  let mainImplicit = implicit

  if (mainStart >= bytes.length) {
    result.error = 'No main dataset found after the file meta.'
    return result
  }

  const mainReader = makeReader(bytes, bigEndian)
  if (!result.preamble && result.nodes.length === 0) {
    // Probe for an explicit-VR structure before falling back to implicit.
    if (looksLikeExplicit(mainReader, mainStart, bytes.length, 3)) {
      mainImplicit = false
      warn('No transfer syntax found; the main dataset looks like explicit VR little endian.')
    } else {
      mainImplicit = true
      warn('No transfer syntax found; assuming implicit VR little endian for the main dataset.')
    }
  }
  // Some writers declare implicit VR but store 4-byte value lengths (a known
  // non-conformant pattern). Probe a few elements both ways and take whichever
  // reads cleanly.
  let lenBytes = 2
  if (mainImplicit) {
    if (
      !looksLikeDataset(mainReader, mainStart, bytes.length, 2, 3) &&
      looksLikeDataset(mainReader, mainStart, bytes.length, 4, 3)
    ) {
      lenBytes = 4
      warn('Non-conformant main dataset: implicit VR with 4-byte value lengths detected.')
    }
  }

  const ctx: Ctx = { r: mainReader, dict, implicit: mainImplicit, lenBytes, warn, nodes: result.nodes }
  const flags: Flags = { malformedAt: null, fatal: false, depthExceeded: false }
  parseDataset(ctx, mainStart, bytes.length, 0, -1, flags)
  fillSpans(result.nodes)

  if (result.nodes.length === 0) {
    result.error = 'No DICOM tags could be parsed; this may not be a DICOM file.'
    return result
  }
  result.ok = true
  return result
}

/** Summary rows shown at the top of the editor (main-dataset tags only). */
export function summarize(p: DicomParse): { label: string; value: string }[] {
  const get = (tag: string) => {
    const t = p.nodes.find((x) => x.tag === tag && x.parent === -1)
    return t ? t.value : ''
  }
  const rows: { label: string; value: string }[] = []
  const add = (label: string, value: string) => {
    if (value) rows.push({ label, value })
  }
  add("Patient's Name", get('(0010,0010)'))
  add("Patient's ID", get('(0010,0020)'))
  add('Modality', get('(0008,0060)'))
  const sop = get('(0008,0016)')
  if (sop) add('SOP Class', SOP_CLASS_NAMES[sop] ?? sop)
  add('Study Date', get('(0008,0020)'))
  add('Manufacturer', get('(0008,0070)'))
  const rowsN = get('(0028,0010)')
  const cols = get('(0028,0011)')
  if (rowsN && cols) add('Dimensions', `${rowsN} \u00d7 ${cols}`)
  add('Transfer Syntax', p.transferSyntaxName ?? (p.transferSyntax ?? ''))
  return rows
}

/** The node tree as plain nested JSON, for export. */
export function toJSON(p: DicomParse): unknown {
  const build = (i: number): object => {
    const n = p.nodes[i]
    const out: Record<string, unknown> = {
      tag: n.tag,
      vr: n.vr,
      name: n.name,
      bytes: n.bytes,
      value: n.value,
    }
    if (n.children.length > 0) {
      out.items = n.children.map((c) => build(c))
    }
    return out
  }
  const top: number[] = []
  for (let i = 0; i < p.nodes.length; i++) if (p.nodes[i].parent === -1) top.push(i)
  return {
    preamble: p.preamble,
    transferSyntax: p.transferSyntax,
    warnings: p.warnings,
    tags: top.map((i) => build(i)),
  }
}
