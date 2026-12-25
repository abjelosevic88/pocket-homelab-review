import type { PDFDocumentProxy, PDFPageProxy } from 'pdfjs-dist'
import type { Rect } from './types'

/** A single row inside a PDF popup menu (e.g. KiCad symbol properties / navigation menu). */
export interface PopupEntry {
  kind: 'prop' | 'page' | 'link' | 'text'
  text: string
  key?: string
  value?: string
  /** 1-based target page number (for KiCad `#0` -> page 1). */
  page?: number
  /** Validated external URL (`http:` / `https:` / `mailto:`). */
  url?: string
}

/** An interactive hotspot on a PDF page, in normalized [0..1] page coordinates. */
export interface PdfInteractiveItem {
  id: string
  kind: 'popup' | 'dest' | 'url' | 'named' | 'note'
  rect: Rect
  title?: string
  entries?: PopupEntry[]
  dest?: string | unknown[]
  url?: string
  action?: string
  noteTitle?: string
  noteBody?: string
}

/** A normalized node from the PDF outline (bookmarks / table of contents). */
export interface OutlineItem {
  id: string
  title: string
  dest: string | unknown[] | null
  url: string | null
  bold?: boolean
  italic?: boolean
  items: OutlineItem[]
}

/** Resolved internal PDF jump target in normalized [0..1] page coordinates. */
export interface ResolvedDest {
  page: number
  /** Normalized vertical coordinate (0 = top, 1 = bottom). */
  y: number
  /** Optional normalized horizontal coordinate (0 = left, 1 = right). */
  x?: number
  /** Optional target box (e.g. KiCad `/FitR` symbol bookmark). */
  rect?: Rect
}

/**
 * Only allow safe, web-openable URL schemes. Never allow `javascript:`, `data:`,
 * `vbscript:`, or local `file:` execution.
 */
export function safeExternalUrl(raw: string | null | undefined): string | null {
  if (!raw) return null
  const s = raw.trim()
  if (!s) return null
  try {
    const u = new URL(s)
    if (u.protocol === 'http:' || u.protocol === 'https:' || u.protocol === 'mailto:') return u.href
  } catch {
    return null
  }
  return null
}

// ============================================================================
// Raw PDF JS Action Extraction (for KiCad `ShM([...])` & `app.popUpMenuEx`)
//
// pdf.js discards non-URL `/S /JavaScript` actions on `/Subtype /Link`
// annotations. KiCad's PDF_PLOTTER encodes component property popups and
// multi-option menus as `/Subtype /Link` with `/A << /S /JavaScript /JS ... >>`.
// We read the already-fetched PDF bytes once via `doc.getData()` and index
// `/JS` strings by their PDF object id (e.g. "4R" -> object 4).
// ============================================================================

/** Decode raw bytes as Latin-1 (1:1 byte-to-char mapping so byte offsets match). */
function bytesToLatin1(bytes: Uint8Array): string {
  const CHUNK = 0x8000
  let out = ''
  for (let i = 0; i < bytes.length; i += CHUNK) {
    out += String.fromCharCode(...bytes.subarray(i, i + CHUNK))
  }
  return out
}

/** Decode a PDF literal string starting at the opening `(` and return [decoded, nextIndex]. */
function readPdfLiteralString(src: string, start: number): [string, number] {
  let i = start + 1 // skip '('
  let depth = 1
  const rawBytes: number[] = []
  while (i < src.length && depth > 0) {
    const ch = src.charCodeAt(i)
    if (ch === 0x5c /* \ */) {
      i++
      if (i >= src.length) break
      const esc = src[i]
      if (esc === 'n') { rawBytes.push(0x0a); i++ }
      else if (esc === 'r') { rawBytes.push(0x0d); i++ }
      else if (esc === 't') { rawBytes.push(0x09); i++ }
      else if (esc === 'b') { rawBytes.push(0x08); i++ }
      else if (esc === 'f') { rawBytes.push(0x0c); i++ }
      else if (esc === '(' || esc === ')' || esc === '\\') { rawBytes.push(esc.charCodeAt(0)); i++ }
      else if (esc === '\r') { i++; if (src[i] === '\n') i++ }
      else if (esc === '\n') { i++ }
      else if (esc >= '0' && esc <= '7') {
        let oct = esc
        i++
        if (i < src.length && src[i] >= '0' && src[i] <= '7') { oct += src[i]; i++ }
        if (i < src.length && src[i] >= '0' && src[i] <= '7') { oct += src[i]; i++ }
        rawBytes.push(parseInt(oct, 8) & 0xff)
      } else {
        rawBytes.push(esc.charCodeAt(0))
        i++
      }
    } else if (ch === 0x28 /* ( */) {
      depth++
      rawBytes.push(ch)
      i++
    } else if (ch === 0x29 /* ) */) {
      depth--
      if (depth > 0) rawBytes.push(ch)
      i++
    } else {
      rawBytes.push(ch & 0xff)
      i++
    }
  }
  return [decodePdfBytes(new Uint8Array(rawBytes)), i]
}

/** Decode a PDF hex string `<...>` starting at `<` and return [decoded, nextIndex]. */
function readPdfHexString(src: string, start: number): [string, number] {
  const end = src.indexOf('>', start + 1)
  if (end < 0) return ['', src.length]
  const hex = src.slice(start + 1, end).replace(/\s+/g, '')
  const padded = hex.length % 2 === 1 ? hex + '0' : hex
  const bytes = new Uint8Array(padded.length / 2)
  for (let i = 0; i < bytes.length; i++) {
    bytes[i] = parseInt(padded.slice(i * 2, i * 2 + 2), 16) || 0
  }
  return [decodePdfBytes(bytes), end + 1]
}

/** Decode PDF text string bytes: UTF-16BE (BOM FE FF), UTF-8 (BOM EF BB BF), or UTF-8/PDFDocEncoding. */
function decodePdfBytes(bytes: Uint8Array): string {
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    let out = ''
    for (let i = 2; i + 1 < bytes.length; i += 2) {
      out += String.fromCharCode((bytes[i] << 8) | bytes[i + 1])
    }
    return out
  }
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    try { return new TextDecoder('utf-8').decode(bytes.subarray(3)) } catch { /* fall through */ }
  }
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch {
    return bytesToLatin1(bytes)
  }
}

/** Skip whitespace and PDF `%` comments. */
function skipPdfWs(src: string, i: number): number {
  while (i < src.length) {
    const c = src.charCodeAt(i)
    if (c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0d || c === 0x0c || c === 0x00) { i++; continue }
    if (c === 0x25 /* % */) {
      while (i < src.length && src.charCodeAt(i) !== 0x0a && src.charCodeAt(i) !== 0x0d) i++
      continue
    }
    break
  }
  return i
}

/** Read a PDF dictionary `<< ... >>` starting at `<<` and return [bodyInside, nextIndex]. */
function readPdfDict(src: string, start: number): [string, number] {
  if (src[start] !== '<' || src[start + 1] !== '<') return ['', start]
  let i = start + 2
  let depth = 1
  while (i < src.length && depth > 0) {
    const ch = src[i]
    if (ch === '(') {
      [, i] = readPdfLiteralString(src, i)
    } else if (ch === '<' && src[i + 1] === '<') {
      depth++
      i += 2
    } else if (ch === '>' && src[i + 1] === '>') {
      depth--
      i += 2
    } else if (ch === '<') {
      [, i] = readPdfHexString(src, i)
    } else if (ch === '%') {
      while (i < src.length && src[i] !== '\n' && src[i] !== '\r') i++
    } else {
      i++
    }
  }
  return [src.slice(start + 2, Math.max(start + 2, i - 2)), i]
}

/** Find the top-level value start index for a given `/Key` inside a PDF dict body. */
function findDictKeyValue(dictBody: string, key: string): number {
  let i = 0
  let depth = 0
  while (i < dictBody.length) {
    i = skipPdfWs(dictBody, i)
    if (i >= dictBody.length) break
    const ch = dictBody[i]
    if (ch === '(') { [, i] = readPdfLiteralString(dictBody, i); continue }
    if (ch === '<' && dictBody[i + 1] === '<') { depth++; i += 2; continue }
    if (ch === '>' && dictBody[i + 1] === '>') { depth = Math.max(0, depth - 1); i += 2; continue }
    if (ch === '<') { [, i] = readPdfHexString(dictBody, i); continue }
    if (ch === '[') { depth++; i++; continue }
    if (ch === ']') { depth = Math.max(0, depth - 1); i++; continue }
    if (ch === '/' && depth === 0) {
      let j = i + 1
      while (j < dictBody.length && !/[\s/<>()[\]{}%]/.test(dictBody[j])) j++
      const name = dictBody.slice(i + 1, j)
      if (name === key) return skipPdfWs(dictBody, j)
      i = j
      continue
    }
    i++
  }
  return -1
}

function readIndirectRef(src: string, start: number): number | null {
  const m = src.slice(start, start + 32).match(/^(\d+)\s+\d+\s+R(?=$|[\s/<>()[\]{}%])/)
  return m ? Number(m[1]) : null
}

/** Decompress a zlib/FlateDecode byte stream using Web Streams API (when available). */
async function inflateBytes(data: Uint8Array): Promise<Uint8Array | null> {
  if (typeof DecompressionStream === 'undefined') return null
  for (const fmt of ['deflate', 'deflate-raw'] as const) {
    try {
      const ds = new DecompressionStream(fmt)
      const writer = ds.writable.getWriter()
      const copy = new Uint8Array(data.byteLength)
      copy.set(data)
      void writer.write(copy).then(() => writer.close()).catch(() => {})
      const buf = await new Response(ds.readable).arrayBuffer()
      return new Uint8Array(buf)
    } catch {
      // try next format
    }
  }
  return null
}

interface RawPdfObj {
  body: string
  streamBytes?: Uint8Array
}

/**
 * Scan raw PDF bytes for indirect objects (including `/ObjStm` compressed objects
 * if present) and return a map from pdf.js annotation id (e.g. `"4R"`) to its
 * JavaScript action string.
 */
export async function extractPdfJsActions(bytes: Uint8Array): Promise<Map<string, string>> {
  const out = new Map<string, string>()
  if (!bytes.length) return out

  const src = bytesToLatin1(bytes)
  // Quick bailout: if the PDF contains no `/JavaScript` anywhere (and no `/ObjStm` that might hide one), skip work
  const hasJs = src.includes('/JavaScript')
  const hasObjStm = src.includes('/ObjStm')
  if (!hasJs && !hasObjStm) return out

  const objects = new Map<number, RawPdfObj>()
  const objHeaderRe = /(?:^|[\r\n\s])(\d+)\s+(\d+)\s+obj(?=[\s/<(\[])/g
  let m: RegExpExecArray | null
  while ((m = objHeaderRe.exec(src)) !== null) {
    const objNum = Number(m[1])
    const bodyStart = skipPdfWs(src, m.index + m[0].length)
    // Find matching endobj, taking care to skip streams cleanly
    let pos = bodyStart
    let streamBytes: Uint8Array | undefined
    let bodyEnd = -1

    if (src[pos] === '<' && src[pos + 1] === '<') {
      const [dictBody, afterDict] = readPdfDict(src, pos)
      const afterWs = skipPdfWs(src, afterDict)
      if (src.startsWith('stream', afterWs)) {
        let sStart = afterWs + 6
        if (src[sStart] === '\r' && src[sStart + 1] === '\n') sStart += 2
        else if (src[sStart] === '\n' || src[sStart] === '\r') sStart += 1
        let searchFrom = sStart
        const lenPos = findDictKeyValue(dictBody, 'Length')
        if (lenPos >= 0 && readIndirectRef(dictBody, lenPos) === null) {
          const directLen = parseInt(dictBody.slice(lenPos), 10)
          if (Number.isFinite(directLen) && directLen >= 0 && sStart + directLen <= src.length) {
            searchFrom = sStart + directLen
          }
        }
        const endStream = src.indexOf('endstream', searchFrom)
        if (endStream >= 0) {
          let sEnd = endStream
          while (sEnd > sStart && (bytes[sEnd - 1] === 0x0a || bytes[sEnd - 1] === 0x0d)) sEnd--
          streamBytes = bytes.subarray(sStart, sEnd)
          bodyEnd = afterDict
          const endObj = src.indexOf('endobj', endStream + 9)
          objHeaderRe.lastIndex = endObj >= 0 ? endObj + 6 : endStream + 9
        }
      } else {
        bodyEnd = afterDict
        const endObj = src.indexOf('endobj', afterDict)
        if (endObj >= 0) objHeaderRe.lastIndex = endObj + 6
      }
    }

    if (bodyEnd < 0) {
      const endObj = src.indexOf('endobj', bodyStart)
      if (endObj < 0) continue
      bodyEnd = endObj
      objHeaderRe.lastIndex = endObj + 6
    }

    objects.set(objNum, { body: src.slice(bodyStart, bodyEnd).trim(), streamBytes })
  }

  // Unpack PDF 1.5+ `/ObjStm` compressed object streams if any exist
  if (hasObjStm) {
    for (const obj of [...objects.values()]) {
      if (!obj.streamBytes || !obj.body.includes('/ObjStm')) continue
      const [dict] = readPdfDict(obj.body, 0)
      const nPos = findDictKeyValue(dict, 'N')
      const fPos = findDictKeyValue(dict, 'First')
      if (nPos < 0 || fPos < 0) continue
      const count = parseInt(dict.slice(nPos), 10)
      const first = parseInt(dict.slice(fPos), 10)
      if (!Number.isFinite(count) || !Number.isFinite(first) || count <= 0) continue
      const inflated = dict.includes('/FlateDecode') ? await inflateBytes(obj.streamBytes) : obj.streamBytes
      if (!inflated) continue
      const stmSrc = bytesToLatin1(inflated)
      const header = stmSrc.slice(0, first).trim().split(/\s+/).map(Number)
      for (let k = 0; k < count && k * 2 + 1 < header.length; k++) {
        const num = header[k * 2]
        const off = first + header[k * 2 + 1]
        const nextOff = k + 1 < count && (k + 1) * 2 + 1 < header.length ? first + header[(k + 1) * 2 + 1] : stmSrc.length
        if (!objects.has(num)) objects.set(num, { body: stmSrc.slice(off, nextOff).trim() })
      }
    }
  }

  // Resolve a PDF `/JS` value (literal string, hex string, indirect string, or indirect stream)
  const resolveJsValue = async (container: string, valPos: number): Promise<string | null> => {
    if (valPos < 0 || valPos >= container.length) return null
    const ch = container[valPos]
    if (ch === '(') return readPdfLiteralString(container, valPos)[0]
    if (ch === '<' && container[valPos + 1] !== '<') return readPdfHexString(container, valPos)[0]
    const ref = readIndirectRef(container, valPos)
    if (ref !== null) {
      const target = objects.get(ref)
      if (!target) return null
      if (target.streamBytes) {
        const raw = target.body.includes('/FlateDecode') ? (await inflateBytes(target.streamBytes)) ?? target.streamBytes : target.streamBytes
        return decodePdfBytes(raw)
      }
      const p = skipPdfWs(target.body, 0)
      if (target.body[p] === '(') return readPdfLiteralString(target.body, p)[0]
      if (target.body[p] === '<' && target.body[p + 1] !== '<') return readPdfHexString(target.body, p)[0]
    }
    return null
  }

  // Extract JS string from an action dictionary (inline or indirect)
  const resolveActionJs = async (container: string, aPos: number): Promise<string | null> => {
    if (aPos < 0 || aPos >= container.length) return null
    let actionBody = ''
    if (container[aPos] === '<' && container[aPos + 1] === '<') {
      [actionBody] = readPdfDict(container, aPos)
    } else {
      const ref = readIndirectRef(container, aPos)
      if (ref === null) return null
      const target = objects.get(ref)
      if (!target || !target.body.startsWith('<<')) return null
      ;[actionBody] = readPdfDict(target.body, 0)
    }
    const sPos = findDictKeyValue(actionBody, 'S')
    if (sPos < 0 || !actionBody.slice(sPos).startsWith('/JavaScript')) return null
    const jsPos = findDictKeyValue(actionBody, 'JS')
    return resolveJsValue(actionBody, jsPos)
  }

  for (const [objNum, obj] of objects) {
    if (!obj.body.startsWith('<<')) continue
    if (!obj.body.includes('/Link') && !obj.body.includes('/Annot')) continue
    const [dict] = readPdfDict(obj.body, 0)
    const subPos = findDictKeyValue(dict, 'Subtype')
    if (subPos < 0 || !dict.slice(subPos).startsWith('/Link')) continue
    const aPos = findDictKeyValue(dict, 'A')
    if (aPos < 0) continue
    const js = await resolveActionJs(dict, aPos)
    if (js) out.set(`${objNum}R`, js)
  }

  return out
}

// ============================================================================
// Safe JS Action Parser (no eval!)
// ============================================================================

/** Read a JS string literal (`"..."` or `'...'`) starting at quote index. */
function readJsString(src: string, start: number): [string, number] | null {
  const quote = src[start]
  if (quote !== '"' && quote !== "'") return null
  let i = start + 1
  let out = ''
  while (i < src.length) {
    const ch = src[i]
    if (ch === '\\') {
      i++
      if (i >= src.length) break
      const e = src[i]
      if (e === 'n') { out += '\n'; i++ }
      else if (e === 'r') { out += '\r'; i++ }
      else if (e === 't') { out += '\t'; i++ }
      else if (e === 'b') { out += '\b'; i++ }
      else if (e === 'f') { out += '\f'; i++ }
      else if (e === 'v') { out += '\v'; i++ }
      else if (e === '0') { out += '\0'; i++ }
      else if (e === 'u' && /^[0-9a-fA-F]{4}/.test(src.slice(i + 1, i + 5))) {
        out += String.fromCharCode(parseInt(src.slice(i + 1, i + 5), 16))
        i += 5
      } else if (e === 'x' && /^[0-9a-fA-F]{2}/.test(src.slice(i + 1, i + 3))) {
        out += String.fromCharCode(parseInt(src.slice(i + 1, i + 3), 16))
        i += 3
      } else {
        out += e
        i++
      }
    } else if (ch === quote) {
      return [out, i + 1]
    } else {
      out += ch
      i++
    }
  }
  return null
}

function classifyPopupRow(label: string, action?: string): PopupEntry | null {
  const text = label.trim()
  if (!text) return null
  const act = (action ?? '').trim()

  // 1. Page jump (KiCad uses "#0", "#1", ... for 0-based pageNum)
  if (/^#\d+$/.test(act)) {
    return { kind: 'page', text, page: parseInt(act.slice(1), 10) + 1 }
  }

  // 2. Check for Key = Value format (KiCad symbol/sheet/label properties)
  const eq = text.indexOf(' = ')
  const key = eq > 0 ? text.slice(0, eq).trim() : undefined
  const value = eq > 0 ? text.slice(eq + 3).trim() : undefined

  // 3. External HTTP(S) link from explicit action or value
  const url = safeExternalUrl(act) ?? (value ? safeExternalUrl(value) : null)
  if (url) {
    if (key && value) return { kind: 'prop', key, value, text, url }
    return { kind: 'link', text, url }
  }

  // 4. Plain Key = Value property
  if (key && value !== undefined) {
    return { kind: 'prop', key, value, text }
  }

  return { kind: 'text', text }
}

/** Parse KiCad `ShM([["Reference = R7"], ["Datasheet = ...", "https://..."], ["Show Page 2", "#1"]]);`. */
function parseKiCadShM(js: string): PopupEntry[] | null {
  const m = js.match(/\bShM\s*\(\s*\[/)
  if (!m || m.index === undefined) return null
  let i = m.index + m[0].length
  const entries: PopupEntry[] = []

  while (i < js.length) {
    while (i < js.length && /[\s,]/.test(js[i])) i++
    if (i >= js.length || js[i] === ']') break
    if (js[i] !== '[') { i++; continue }
    i++ // skip '['
    const tuple: string[] = []
    while (i < js.length) {
      while (i < js.length && /[\s,]/.test(js[i])) i++
      if (i >= js.length || js[i] === ']') { i++; break }
      if (js[i] === '"' || js[i] === "'") {
        const r = readJsString(js, i)
        if (!r) break
        tuple.push(r[0])
        i = r[1]
      } else {
        // skip unknown token until comma or ']'
        while (i < js.length && js[i] !== ',' && js[i] !== ']') i++
      }
    }
    if (tuple.length > 0) {
      const entry = classifyPopupRow(tuple[0], tuple[1])
      if (entry) entries.push(entry)
    }
  }
  return entries.length > 0 ? entries : null
}

/** Parse direct `app.popUpMenuEx({ cName: ..., cReturn: ... }, ...)` or `app.popUpMenu("a", "b")`. */
function parsePopUpMenu(js: string): PopupEntry[] | null {
  const m = js.match(/\bapp\.popUpMenu(?:Ex)?\s*\(/)
  if (!m || m.index === undefined) return null
  let i = m.index + m[0].length
  const entries: PopupEntry[] = []
  let depth = 1

  while (i < js.length && depth > 0) {
    while (i < js.length && /[\s,]/.test(js[i])) i++
    if (i >= js.length) break
    if (js[i] === ')') { depth--; i++; break }
    if (js[i] === '{') {
      // Parse object { cName: "...", cReturn: "..." }
      let objDepth = 1
      let cName = ''
      let cReturn = ''
      i++
      while (i < js.length && objDepth > 0) {
        while (i < js.length && /[\s,]/.test(js[i])) i++
        if (js[i] === '}') { objDepth--; i++; break }
        if (js[i] === '{') { objDepth++; i++; continue }
        const km = js.slice(i).match(/^(['"]?)(cName|cReturn|[A-Za-z_$][\w$]*)\1\s*:/)
        if (km) {
          const prop = km[2]
          i += km[0].length
          while (i < js.length && /\s/.test(js[i])) i++
          if (js[i] === '"' || js[i] === "'") {
            const r = readJsString(js, i)
            if (r) {
              if (prop === 'cName') cName = r[0]
              else if (prop === 'cReturn') cReturn = r[0]
              i = r[1]
              continue
            }
          }
        }
        i++
      }
      if (cName) {
        const e = classifyPopupRow(cName, cReturn)
        if (e) entries.push(e)
      }
    } else if (js[i] === '"' || js[i] === "'") {
      const r = readJsString(js, i)
      if (!r) break
      const e = classifyPopupRow(r[0])
      if (e) entries.push(e)
      i = r[1]
    } else {
      if (js[i] === '(') depth++
      i++
    }
  }
  return entries.length > 0 ? entries : null
}

export type ParsedJsAction =
  | { kind: 'popup'; entries: PopupEntry[] }
  | { kind: 'page'; page: number }
  | { kind: 'url'; url: string }

/** Safely interpret a PDF Link `/JavaScript` action without executing code. */
export function parsePdfJsAction(js: string): ParsedJsAction | null {
  const shm = parseKiCadShM(js)
  if (shm) return { kind: 'popup', entries: shm }

  const pop = parsePopUpMenu(js)
  if (pop) return { kind: 'popup', entries: pop }

  const pageMatch = js.match(/\b(?:this\.)?pageNum\s*=\s*(\d+)/)
  if (pageMatch) return { kind: 'page', page: parseInt(pageMatch[1], 10) + 1 }

  const urlMatch = js.match(/\bapp\.launchURL\s*\(\s*(['"])/)
  if (urlMatch && urlMatch.index !== undefined) {
    const qStart = urlMatch.index + urlMatch[0].length - 1
    const r = readJsString(js, qStart)
    const safe = r ? safeExternalUrl(r[0]) : null
    if (safe) return { kind: 'url', url: safe }
  }

  return null
}

// ============================================================================
// Page Annotation Extraction (Links, KiCad Popups, Standard PDF Notes)
// ============================================================================

function toNormRect(rect: number[], vp: { width: number; height: number; convertToViewportPoint: (x: number, y: number) => number[] }): Rect | null {
  if (!Array.isArray(rect) || rect.length < 4 || vp.width <= 0 || vp.height <= 0) return null
  const [vx1, vy1] = vp.convertToViewportPoint(rect[0], rect[1])
  const [vx2, vy2] = vp.convertToViewportPoint(rect[2], rect[3])
  const x1 = Math.max(0, Math.min(1, Math.min(vx1, vx2) / vp.width))
  const y1 = Math.max(0, Math.min(1, Math.min(vy1, vy2) / vp.height))
  const x2 = Math.max(0, Math.min(1, Math.max(vx1, vx2) / vp.width))
  const y2 = Math.max(0, Math.min(1, Math.max(vy1, vy2) / vp.height))
  if (x2 - x1 <= 0 && y2 - y1 <= 0) return null
  return { x: x1, y: y1, w: x2 - x1, h: y2 - y1 }
}

function popupTitle(entries: PopupEntry[]): string | undefined {
  const ref = entries.find(e => e.key?.toLowerCase() === 'reference')?.value
  const val = entries.find(e => e.key?.toLowerCase() === 'value')?.value
  if (ref && val) return `${ref} · ${val}`
  if (ref) return ref
  const name = entries.find(e => e.key?.toLowerCase() === 'sheetname' || e.key?.toLowerCase() === 'name')?.value
  if (name) return name
  return undefined
}

// Minimal shape of annotation objects returned by pdf.js `page.getAnnotations()`.
interface RawPdfJsAnnotation {
  id?: string
  subtype?: string
  rect?: number[]
  dest?: string | unknown[]
  url?: string
  unsafeUrl?: string
  action?: string
  contentsObj?: { str?: string }
  titleObj?: { str?: string }
  parentId?: string
  hasPopup?: boolean
}

/** Load all interactive items (KiCad property popups, links, embedded PDF notes) for one page. */
export async function loadPageInteractive(
  page: PDFPageProxy,
  jsActions: Map<string, string>,
): Promise<PdfInteractiveItem[]> {
  const vp = page.getViewport({ scale: 1 })
  const raw = (await page.getAnnotations({ intent: 'display' })) as RawPdfJsAnnotation[]
  const items: PdfInteractiveItem[] = []
  const seenNoteParents = new Set<string>()

  for (const a of raw) {
    if (!a.rect) continue
    const rect = toNormRect(a.rect, vp)
    if (!rect) continue
    const id = a.id || `${items.length}`

    if (a.subtype === 'Link') {
      // 1. Check KiCad / PDF JS action first
      const js = a.id ? jsActions.get(a.id) : undefined
      if (js) {
        const parsed = parsePdfJsAction(js)
        if (parsed?.kind === 'popup') {
          items.push({ id, kind: 'popup', rect, title: popupTitle(parsed.entries), entries: parsed.entries })
          continue
        }
        if (parsed?.kind === 'page') {
          items.push({
            id,
            kind: 'popup',
            rect,
            entries: [{ kind: 'page', text: `Go to page ${parsed.page}`, page: parsed.page }],
          })
          continue
        }
        if (parsed?.kind === 'url') {
          items.push({ id, kind: 'url', rect, url: parsed.url, title: parsed.url })
          continue
        }
      }

      // 2. Internal PDF destination (`/Dest` or `/GoTo`)
      if (a.dest) {
        items.push({ id, kind: 'dest', rect, dest: a.dest })
        continue
      }

      // 3. Named action (`NextPage`, `PrevPage`, `FirstPage`, `LastPage`, `GoBack`, `GoForward`)
      if (a.action) {
        items.push({ id, kind: 'named', rect, action: a.action })
        continue
      }

      // 4. External URI
      const url = safeExternalUrl(a.url || a.unsafeUrl)
      if (url) {
        items.push({ id, kind: 'url', rect, url, title: url })
        continue
      }
      continue
    }

    // 5. Embedded PDF Text / Markup annotations with readable notes (skip raw Popup children)
    if (a.subtype === 'Popup') continue
    const body = a.contentsObj?.str?.trim()
    if (body && !seenNoteParents.has(id)) {
      seenNoteParents.add(id)
      const noteTitle = a.titleObj?.str?.trim() || a.subtype || 'Note'
      items.push({ id, kind: 'note', rect, noteTitle, noteBody: body })
    }
  }

  return items
}

/**
 * Pick the best interactive item at normalized page point `(nx, ny)`.
 * Prefers the tightest bounding box (so a symbol/pin inside a hierarchical sheet
 * wins over the sheet box) and adds a tiny touch/click forgiveness around thin
 * elements such as schematic wires.
 */
export function hitTestInteractive(items: PdfInteractiveItem[], nx: number, ny: number): PdfInteractiveItem | null {
  let best: PdfInteractiveItem | null = null
  let bestScore = Infinity
  const pad = 0.004

  for (const item of items) {
    const r = item.rect
    const px = r.w < 0.012 ? pad : 0.001
    const py = r.h < 0.012 ? pad : 0.001
    if (nx < r.x - px || nx > r.x + r.w + px || ny < r.y - py || ny > r.y + r.h + py) continue
    const area = Math.max(r.w, 0.002) * Math.max(r.h, 0.002)
    // Prefer direct links/popups slightly over passive notes of the same size
    const tie = item.kind === 'note' ? 1.0001 : 1
    const score = area * tie
    if (score < bestScore) {
      bestScore = score
      best = item
    }
  }
  return best
}

// ============================================================================
// PDF Destination Resolution & Outline Tree
// ============================================================================

/** Resolve a PDF named destination or explicit destination array into page + normalized coords. */
export async function resolvePdfDest(doc: PDFDocumentProxy, rawDest: string | unknown[]): Promise<ResolvedDest | null> {
  const dest = typeof rawDest === 'string' ? await doc.getDestination(rawDest) : rawDest
  if (!Array.isArray(dest) || dest.length === 0) return null

  const ref = dest[0]
  let pageIndex = -1
  if (typeof ref === 'number' && Number.isInteger(ref)) {
    pageIndex = ref
  } else if (ref && typeof ref === 'object') {
    try {
      pageIndex = await doc.getPageIndex(ref as Parameters<PDFDocumentProxy['getPageIndex']>[0])
    } catch {
      return null
    }
  }
  if (pageIndex < 0 || pageIndex >= doc.numPages) return null

  const pageNum = pageIndex + 1
  const modeObj = dest[1] as { name?: string } | undefined
  const mode = modeObj?.name || ''

  const page = await doc.getPage(pageNum)
  const vp = page.getViewport({ scale: 1 })
  const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : null)

  if (mode === 'FitR') {
    const l = num(dest[2]), b = num(dest[3]), r = num(dest[4]), t = num(dest[5])
    if (l !== null && b !== null && r !== null && t !== null) {
      const rect = toNormRect([l, b, r, t], vp)
      if (rect) return { page: pageNum, x: rect.x + rect.w / 2, y: rect.y + rect.h / 2, rect }
    }
  }

  if (mode === 'XYZ') {
    const left = num(dest[2])
    const top = num(dest[3])
    const [vx, vy] = vp.convertToViewportPoint(left ?? 0, top ?? vp.viewBox[3])
    return {
      page: pageNum,
      x: left !== null ? Math.max(0, Math.min(1, vx / vp.width)) : undefined,
      y: top !== null ? Math.max(0, Math.min(1, vy / vp.height)) : 0,
    }
  }

  if (mode === 'FitH' || mode === 'FitBH') {
    const top = num(dest[2])
    if (top !== null) {
      const [, vy] = vp.convertToViewportPoint(0, top)
      return { page: pageNum, y: Math.max(0, Math.min(1, vy / vp.height)) }
    }
  }

  if (mode === 'FitV' || mode === 'FitBV') {
    const left = num(dest[2])
    if (left !== null) {
      const [vx] = vp.convertToViewportPoint(left, 0)
      return { page: pageNum, x: Math.max(0, Math.min(1, vx / vp.width)), y: 0 }
    }
  }

  return { page: pageNum, y: 0 }
}

/** Load and normalize the PDF document outline (bookmarks / TOC). */
export async function loadPdfOutline(doc: PDFDocumentProxy): Promise<OutlineItem[]> {
  try {
    const raw = await doc.getOutline()
    if (!raw || !raw.length) return []
    let seq = 0
    const walk = (nodes: typeof raw): OutlineItem[] =>
      nodes.map(n => ({
        id: `ol-${++seq}`,
        title: (n.title || '').trim() || '(Untitled)',
        dest: n.dest ?? null,
        url: safeExternalUrl(n.url),
        bold: !!n.bold,
        italic: !!n.italic,
        items: n.items?.length ? walk(n.items) : [],
      }))
    return walk(raw)
  } catch {
    return []
  }
}

/** Filter outline tree by case-insensitive substring, preserving matching ancestors. */
export function filterOutline(nodes: OutlineItem[], query: string): OutlineItem[] {
  const q = query.trim().toLowerCase()
  if (!q) return nodes
  const out: OutlineItem[] = []
  for (const n of nodes) {
    const selfMatch = n.title.toLowerCase().includes(q)
    const kids = filterOutline(n.items, q)
    if (selfMatch || kids.length > 0) {
      out.push({ ...n, items: selfMatch ? n.items : kids })
    }
  }
  return out
}
