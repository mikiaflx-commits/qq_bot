import { lookup } from 'node:dns'
import { get } from 'node:https'
import { BlockList } from 'node:net'
import { Readable } from 'node:stream'

const MAX_IMAGE = 5 * 1024 * 1024
const MAX_BATCH = 2 * MAX_IMAGE
const CDN = new Set([
  'multimedia.nt.qq.com.cn', 'multimedia.nt.qq.com',
  'gchat.qpic.cn', 'c2cpicdw.qpic.cn', 'qqbot.ugcimg.cn'
])
const TYPES = new Set(['image/png', 'image/jpeg', 'image/webp'])

function mime(value) {
  const type = typeof value === 'string' ? value.split(';', 1)[0].trim().toLowerCase() : ''
  return type === 'image/jpg' ? 'image/jpeg' : type
}

const isImage = attachment => mime(attachment?.content_type).startsWith('image/')

export function hasImages(attachments) {
  return Array.isArray(attachments) && attachments.some(isImage)
}

function check(ok) {
  if (!ok) throw new Error('Invalid QQ image')
}

function cdnURL(value) {
  check(typeof value === 'string' && value.length <= 8192 && !/[\s\\#\x00-\x1f\x7f]/.test(value))
  const match = /^(?:https:\/\/|\/\/)?([a-z0-9.-]+)(?::443)?\//i.exec(value)
  check(match && CDN.has(match[1].toLowerCase()))
  const url = new URL(value.replace(/^(?:https:\/\/|\/\/)?/i, 'https://'))
  check(url.protocol === 'https:' && CDN.has(url.hostname) && !url.username && !url.password && !url.port)
  return url.href
}

// Validate the addresses used by the TLS socket itself, avoiding a second DNS resolution.
const excluded = new BlockList()
for (const [network, bits] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24],
  ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24],
  ['203.0.113.0', 24], ['224.0.0.0', 3]
]) excluded.addSubnet(network, bits)
const unicast6 = new BlockList()
unicast6.addSubnet('2000::', 3, 'ipv6')
for (const [network, bits] of [
  ['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20]
]) excluded.addSubnet(network, bits, 'ipv6')

function publicLookup(hostname, options, callback) {
  lookup(hostname, { ...options, all: true }, (error, records) => {
    if (error) return callback(error)
    const safe = records.filter(({ address, family }) => family === 4
      ? !excluded.check(address)
      : family === 6 && unicast6.check(address, 'ipv6') && !excluded.check(address, 'ipv6'))
    if (!safe.length) return callback(new Error('QQ image host unavailable'))
    if (options.all) callback(null, safe)
    else callback(null, safe[0].address, safe[0].family)
  })
}

// Native HTTPS never follows redirects. A fresh socket runs the guarded lookup for every URL.
function download(url, { signal }) {
  return new Promise((resolve, reject) => {
    get(url, { agent: false, lookup: publicLookup, signal }, response => {
      resolve({
        status: response.statusCode,
        headers: { get: name => response.headers[name] },
        body: Readable.toWeb(response)
      })
    }).on('error', reject)
  })
}

const PNG = Buffer.from('89504e470d0a1a0a', 'hex')
const JPEG = Buffer.from('ffd8ff', 'hex')

function signature(bytes) {
  if (bytes.subarray(0, 8).equals(PNG)) return 'image/png'
  if (bytes.subarray(0, 3).equals(JPEG)) return 'image/jpeg'
  if (bytes.toString('latin1', 0, 4) === 'RIFF' && bytes.toString('latin1', 8, 12) === 'WEBP') return 'image/webp'
  return ''
}

async function readImage(response, type, limit, signal) {
  const reader = response.body.getReader()
  try {
    check(response.status === 200 && !response.redirected)
    check(mime(response.headers.get('content-type')) === type)
    const length = response.headers.get('content-length')
    if (length != null) check(/^\d+$/.test(length) && Number(length) <= limit)
    const chunks = []
    let size = 0
    while (true) {
      signal.throwIfAborted()
      const { done, value } = await reader.read()
      if (done) break
      size += value.byteLength
      check(size <= limit)
      chunks.push(value)
    }
    const bytes = Buffer.concat(chunks, size)
    check(signature(bytes) === type)
    return bytes
  } finally {
    await reader.cancel().catch(() => {})
  }
}

export async function loadImages(attachments, { signal, send = fetch } = {}) {
  if (!hasImages(attachments)) return []
  try {
    const images = attachments.filter(isImage)
    check(images.length <= 3)
    let declared = 0
    const sources = images.map(image => {
      const type = mime(image.content_type)
      const size = Number(image.size ?? 0)
      declared += size
      check(TYPES.has(type) && Number.isSafeInteger(size) && size >= 0 && size <= MAX_IMAGE && declared <= MAX_BATCH)
      return { url: cdnURL(image.url), type }
    })
    const timeout = AbortSignal.timeout(15_000)
    const stop = signal ? AbortSignal.any([signal, timeout]) : timeout
    // Node's built-in fetch does not expose a per-request DNS lookup option.
    const request = send === fetch ? download : send
    const result = []
    let remaining = MAX_BATCH
    for (const { url, type } of sources) {
      stop.throwIfAborted()
      check(remaining > 0)
      const response = await request(url, { signal: stop, redirect: 'error', credentials: 'omit', referrerPolicy: 'no-referrer' })
      const bytes = await readImage(response, type, Math.min(MAX_IMAGE, remaining), stop)
      stop.throwIfAborted()
      remaining -= bytes.length
      result.push('data:' + type + ';base64,' + bytes.toString('base64'))
    }
    return result
  } catch {
    // Transport errors may contain the full signed URL. Never expose the original error.
    throw new Error('QQ image unavailable')
  }
}
