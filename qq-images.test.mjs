import assert from 'node:assert/strict'
import { test } from 'node:test'
import dns from 'node:dns'
import https from 'node:https'
import { syncBuiltinESMExports } from 'node:module'
import { hasImages, loadImages } from './qq-images.mjs'

const MiB = 1024 * 1024
const png = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex')
const jpg = Buffer.from('ffd8ffe000104a46494600', 'hex')
const webp = Buffer.from('RIFF....WEBPVP8 ')
const attachment = { content_type: 'image/png', url: 'multimedia.nt.qq.com.cn/download?key=mock' }
const response = (data = png, type = 'image/png', headers = {}) =>
  new Response(data, { headers: { 'content-type': type, ...headers } })
const unavailable = { message: 'QQ image unavailable' }

test('ignores empty messages and non-image files including image-like filenames', async () => {
  for (const attachments of [undefined, null, {}, [], [null, { content_type: 'audio/wav', filename: '1.jpg' }]]) {
    assert.equal(hasImages(attachments), false)
    assert.deepEqual(await loadImages(attachments, { send: assert.fail }), [])
  }
})

test('uses HTTPS, preserves order and signed queries, checks supported signatures', async () => {
  const images = [
    attachment, { content_type: 'audio/wav' },
    { content_type: 'image/jpg', url: '//gchat.qpic.cn/a?b=1%2B2&c=2' },
    { content_type: 'image/webp', url: 'https://multimedia.nt.qq.com/file' }
  ]
  const seen = []
  const mocks = [response(), response(jpg, 'IMAGE/JPEG; charset=binary'), response(webp, 'image/webp')]
  assert.equal(hasImages(images), true)
  const loaded = await loadImages(images, { send: async (url, options) => {
    seen.push(url)
    assert.equal(options.redirect, 'error')
    assert.equal(options.credentials, 'omit')
    assert.ok(options.signal instanceof AbortSignal)
    return mocks.shift()
  } })
  assert.deepEqual(seen, [
    'https://' + attachment.url, 'https://gchat.qpic.cn/a?b=1%2B2&c=2', 'https://multimedia.nt.qq.com/file'
  ])
  assert.deepEqual(loaded, [
    'data:image/png;base64,' + png.toString('base64'),
    'data:image/jpeg;base64,' + jpg.toString('base64'),
    'data:image/webp;base64,' + webp.toString('base64')
  ])
})

test('rejects unknown hosts and ambiguous URLs before requesting any image', async () => {
  let calls = 0
  for (const url of [
    null, '', 'http://gchat.qpic.cn/a', 'file:///a', 'https://evil.qpic.cn/a', '//127.0.0.1/a',
    '//[::1]/a', '///gchat.qpic.cn/a', 'https://gchat.qpic.cn.attacker.invalid/a',
    'https://gchat.qpic.cn@localhost/a', 'https://user:@gchat.qpic.cn/a', 'https://gchat.qpic.cn:8443/a',
    'https://gchat.qpic.cn\\@localhost/a', 'https://gchat%2eqpic.cn/a', 'gchat.qpic.cn/\r\nhello'
  ]) {
    await assert.rejects(loadImages([attachment, { ...attachment, url }], {
      send: () => { calls++; return response() }
    }), unavailable)
  }
  assert.equal(calls, 0)
})

test('production transport filters private, loopback, link-local and reserved DNS results at connect time', async t => {
  let lookup
  let addresses
  t.mock.method(https, 'get', (_url, options) => {
    lookup = options.lookup
    throw new Error('mocked connection')
  })
  t.mock.method(dns, 'lookup', (_host, _options, done) => done(null, addresses))
  syncBuiltinESMExports()
  try {
    await assert.rejects(loadImages([attachment]), unavailable)
    assert.equal(typeof lookup, 'function')
    addresses = [
      '127.0.0.1', '10.1.2.3', '100.64.1.2', '169.254.169.254', '192.168.1.1', '172.31.1.1',
      '224.0.0.1', '::1', '::ffff:127.0.0.1', 'fe80::1', 'fd00::a', '2001:db8::5', '2002::1'
    ].map(address => ({ address, family: address.includes(':') ? 6 : 4 }))
    lookup('gchat.qpic.cn', { all: true }, error => assert.ok(error))
    const allowed = [{ address: '1.1.1.1', family: 4 }, { address: '2606:4700:4700::1111', family: 6 }]
    addresses.push(...allowed)
    lookup('gchat.qpic.cn', { all: true }, (error, records) => {
      assert.ifError(error)
      assert.deepEqual(records, allowed)
    })
  } finally {
    t.mock.restoreAll()
    syncBuiltinESMExports()
  }
})

test('preflights declared count, size and unsupported MIME types', async () => {
  let calls = 0
  for (const images of [
    Array(4).fill(attachment), [{ ...attachment, size: 5 * MiB + 1 }],
    Array(3).fill({ ...attachment, size: 4 * MiB }),
    [{ ...attachment, content_type: 'image/svg+xml' }], [{ ...attachment, content_type: 'image/gif' }]
  ]) {
    await assert.rejects(loadImages(images, { send: () => { calls++; return response() } }), unavailable)
  }
  assert.equal(calls, 0)
})

test('fails closed for redirects, error pages, type mismatches, untrusted signatures and excessive sizes', async () => {
  for (const mock of [
    new Response(png, { status: 302, headers: { 'content-type': 'image/png' } }),
    new Response(png, { status: 403 }), { ...response(), body: response().body, redirected: true, status: 200, headers: response().headers },
    response(png, 'text/html'), response(jpg, 'image/jpeg'), response(jpg), response('<html>'),
    response(png, 'image/png', { 'content-length': 5 * MiB + 1 }),
    response(Buffer.concat([png, Buffer.alloc(5 * MiB)]), 'image/png', { 'content-length': 1 })
  ]) {
    await assert.rejects(loadImages([attachment], { send: () => mock }), unavailable)
  }
})

test('counts actual streamed bytes across images and accepts the exact batch limit', async () => {
  const large = Buffer.alloc(5 * MiB)
  png.copy(large)
  const send = () => response(large)
  assert.equal((await loadImages([attachment, attachment], { send })).length, 2)
  const mocks = [response(png), response(large), response(large)]
  await assert.rejects(loadImages(Array(3).fill(attachment), { send: () => mocks.shift() }), unavailable)
})

test('respects caller cancellation and strips signed URLs from transport failures', async () => {
  const controller = new AbortController()
  await assert.rejects(loadImages([attachment], { signal: controller.signal, send: (_, { signal }) => {
    controller.abort()
    assert.ok(signal.aborted)
    return response()
  } }), unavailable)
  await assert.rejects(loadImages([attachment], { send: url => { throw new Error(url) } }), error => {
    assert.equal(error.message, unavailable.message)
    assert.equal(error.cause, undefined)
    assert.doesNotMatch(error.stack, /key=mock/)
    return true
  })
})
