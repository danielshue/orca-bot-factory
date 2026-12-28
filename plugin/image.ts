// What is published of a picture: the image itself. Camera data (EXIF, GPS), text and comments, profiles and anything
// appended are left behind. A file that does not parse is refused, not guessed at.

export type Ext = 'png' | 'jpg' | 'webp'

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

/** What the bytes are, whatever the file is called. */
export function imageType(b: Buffer): Ext | null {
  if (b.length > 8 && b.subarray(0, 8).equals(PNG)) return 'png'
  if (b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'jpg'
  if (b.length > 12 && b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP') return 'webp'
  return null
}

/** Chunks a picture is drawn from (and animation); every other chunk goes. */
const PNG_KEEP = new Set(['IHDR', 'PLTE', 'IDAT', 'IEND', 'tRNS', 'gAMA', 'cHRM', 'sRGB', 'sBIT', 'bKGD', 'pHYs', 'acTL', 'fcTL', 'fdAT'])

function png(b: Buffer): Buffer | null {
  const out = [PNG]
  let data = false
  for (let i = 8; i + 12 <= b.length; ) {
    const end = i + 12 + b.readUInt32BE(i)
    const type = b.toString('latin1', i + 4, i + 8)
    if (end > b.length || (i === 8 && type !== 'IHDR')) return null
    if (PNG_KEEP.has(type)) out.push(b.subarray(i, end))
    data ||= type === 'IDAT'
    if (type === 'IEND') return data ? Buffer.concat(out) : null
    i = end
  }
  return null
}

/** The turn a camera asks for (EXIF tag 0x0112): the one thing of EXIF that changes what is seen. */
function orientation(tiff: Buffer): number {
  const le = tiff.toString('latin1', 0, 2) === 'II'
  const u16 = (at: number) => (at + 2 > tiff.length ? 0 : le ? tiff.readUInt16LE(at) : tiff.readUInt16BE(at))
  if (tiff.length < 8) return 1
  const ifd = le ? tiff.readUInt32LE(4) : tiff.readUInt32BE(4)
  for (let n = 0, at = ifd + 2; n < u16(ifd) && at + 12 <= tiff.length; n++, at += 12) if (u16(at) === 0x0112) return u16(at + 8)
  return 1
}

/** An EXIF segment that says nothing but the turn. */
const turned = (n: number) =>
  Buffer.from([0xff, 0xe1, 0, 34, ...Buffer.from('Exif\0\0'), 0x4d, 0x4d, 0, 42, 0, 0, 0, 8, 0, 1, 0x01, 0x12, 0, 3, 0, 0, 0, 1, 0, n, 0, 0, 0, 0, 0, 0])

function jpg(b: Buffer): Buffer | null {
  const out: Buffer[] = [b.subarray(0, 2)]
  let scan = false
  for (let i = 2; i + 1 < b.length; ) {
    if (b[i] !== 0xff) return null
    const m = b[i + 1]
    if (m === 0xff) {
      i++
      continue
    }
    if (m === 0xd9) return scan ? Buffer.concat([...out, b.subarray(i, i + 2)]) : null
    if (i + 4 > b.length) return null
    const end = i + 2 + b.readUInt16BE(i + 2)
    if (end < i + 4 || end > b.length) return null
    const body = b.subarray(i + 4, end)
    // Tables, frame and scan headers; of the application segments only Adobe's colour transform.
    if ((m >= 0xc0 && m <= 0xcf && m !== 0xc8) || (m >= 0xda && m <= 0xdd)) out.push(b.subarray(i, end))
    else if (m === 0xee && body.length >= 12 && body.toString('latin1', 0, 5) === 'Adobe') out.push(Buffer.from([0xff, 0xee, 0, 14]), body.subarray(0, 12))
    else if (m === 0xe1 && body.toString('latin1', 0, 6) === 'Exif\0\0') {
      const n = orientation(body.subarray(6))
      if (n > 1 && n <= 8) out.push(turned(n))
    } else if (!((m >= 0xe0 && m <= 0xef) || m === 0xfe)) return null
    i = end
    if (m !== 0xda) continue
    // The scan's data runs to the next marker; 0xff00 and the restart markers are part of it.
    let j = i
    while (j + 1 < b.length && !(b[j] === 0xff && b[j + 1] !== 0 && !(b[j + 1] >= 0xd0 && b[j + 1] <= 0xd7))) j++
    out.push(b.subarray(i, j))
    scan = true
    i = j
  }
  return null
}

function riffChunks(b: Buffer): { type: string; data: Buffer }[] | null {
  const out: { type: string; data: Buffer }[] = []
  for (let i = 0; i < b.length; ) {
    if (i + 8 > b.length) return null
    const size = b.readUInt32LE(i + 4)
    if (i + 8 + size > b.length) return null
    out.push({ type: b.toString('latin1', i, i + 4), data: b.subarray(i + 8, i + 8 + size) })
    i += 8 + size + (size & 1)
  }
  return out
}

function riff(type: string, data: Buffer): Buffer {
  const head = Buffer.alloc(8)
  head.write(type, 'latin1')
  head.writeUInt32LE(data.length, 4)
  return Buffer.concat([head, data, Buffer.alloc(data.length & 1)])
}

const FRAME = ['ALPH', 'VP8 ', 'VP8L']

function webp(b: Buffer): Buffer | null {
  const size = b.readUInt32LE(4)
  if (size < 4 || 8 + size > b.length) return null
  const chunks = riffChunks(b.subarray(12, 8 + size))
  if (!chunks) return null
  const out: Buffer[] = [Buffer.from('WEBP')]
  let drawn = false
  for (const { type, data } of chunks) {
    if (FRAME.includes(type) || type === 'ANIM') out.push(riff(type, data))
    else if (type === 'VP8X') {
      const flags = Buffer.from(data)
      flags[0] &= ~(0x20 | 0x08 | 0x04) // no profile, EXIF or XMP
      out.push(riff(type, flags))
    } else if (type === 'ANMF') {
      // A frame is a 16-byte header and chunks of its own.
      const inner = data.length >= 16 ? riffChunks(data.subarray(16)) : null
      if (!inner) return null
      out.push(riff(type, Buffer.concat([data.subarray(0, 16), ...inner.filter((c) => FRAME.includes(c.type)).map((c) => riff(c.type, c.data))])))
    }
    drawn ||= type === 'VP8 ' || type === 'VP8L' || type === 'ANMF'
  }
  return drawn ? riff('RIFF', Buffer.concat(out)) : null
}

/** The picture without what travels with it; null when it is not a picture that parses. */
export function cleanImage(b: Buffer): { data: Buffer; ext: Ext } | null {
  const ext = imageType(b)
  if (!ext) return null
  const data = { png, jpg, webp }[ext](b)
  return data ? { data, ext } : null
}
