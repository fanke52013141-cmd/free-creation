'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const {
  makeEditWire, assertEditWire, startEditFixture, original, edited,
  modelId, fake, editPrompt, generationProbe, editProbe
} = require('./gui-image-edit.cjs')
const { pngSize } = require('./native-utils.cjs')
const probe = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAYAAABzenr0AAAABHNCSVQICAgIfAhkiAAAAAFzUkdCAK7OHOkAAAAvSURBVFiF7c4xAQAwDIAwNv+eWxl9ggHypqbD/uUcAAAAAAAAAAAAAAAAAACgagEw4wI+0ujnJgAAAABJRU5ErkJggg==', 'base64')
const auth = { authorization: 'Bearer ' + fake }
const formalPrompt = editPrompt + '\n\n第 1 张是原图，第 2 张是带标注的原图'
function annotatedWireBytes() {
  // Valid same-size PNG with distinct bytes for this transport-only test.
  // The native E2E draws and renders the real visual rectangle instead.
  const body = Buffer.from('fixture\x00different reference')
  const chunk = Buffer.concat([Buffer.from('tEXt'), body])
  let crc = 0xffffffff
  for (const byte of chunk) {
    crc ^= byte
    for (let i = 0; i < 8; i++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0)
  }
  const length = Buffer.alloc(4); length.writeUInt32BE(body.length)
  const checksum = Buffer.alloc(4); checksum.writeUInt32BE((crc ^ 0xffffffff) >>> 0)
  return Buffer.concat([original.subarray(0, -12), length, chunk, checksum, original.subarray(-12)])
}
function editForm(prompt, images, field = 'image[]') {
  const form = new FormData()
  form.set('model', modelId)
  form.set('n', '1')
  form.set('size', '1024x1024')
  form.set('prompt', prompt)
  for (let i = 0; i < images.length; i++) form.append(field, new Blob([images[i]], { type: 'image/png' }), 'ref' + i + '.png')
  return form
}
async function sendForm(wire, form) {
  const req = new Request('http://127.0.0.1/v1/images/edits', {
    method: 'POST', headers: auth, body: form
  })
  return wire.handle('POST', '/v1/images/edits', Object.fromEntries(req.headers), Buffer.from(await req.arrayBuffer()))
}
test('strict standard OpenAI multipart fixture distinguishes edit verification and actual two-reference edit', async () => {
  const wire = makeEditWire()
  assert.equal(pngSize(probe).join('x'), '32x32')
  const discovered = await wire.handle('GET', '/v1/models', auth, Buffer.alloc(0))
  assert.deepEqual(discovered.data, [{ id: modelId, object: 'model' }])
  await wire.handle('POST', '/v1/images/generations', { ...auth, 'content-type': 'application/json' },
    Buffer.from(JSON.stringify({ model: modelId, prompt: generationProbe, n: 1 })))
  await sendForm(wire, editForm(editProbe, [probe, probe]))
  const result = await sendForm(wire, editForm(formalPrompt, [original, annotatedWireBytes()]))
  assert.deepEqual(Buffer.from(result.data[0].b64_json, 'base64'), edited)
  assertEditWire(wire)
})
test('probe cannot be faked with a single image; formal edit cannot precede proof', async () => {
  const first = makeEditWire()
  await assert.rejects(sendForm(first, editForm(editProbe, [probe], 'image')))
  assert.equal(first.state().editValidation, 0)
  const second = makeEditWire()
  await assert.rejects(sendForm(second, editForm(formalPrompt, [original, annotatedWireBytes()])))
  assert.equal(second.state().edit, 0)
})
test('formal wire must carry the exact original and a distinct same-size annotated reference', async () => {
  for (const refs of [[edited, original], [original, original], [original, edited]]) {
    const wire = makeEditWire()
    await sendForm(wire, editForm(editProbe, [probe, probe]))
    await assert.rejects(sendForm(wire, editForm(formalPrompt, refs)))
    assert.equal(wire.state().edit, 0)
  }
})
test('loopback HTTP fixture rejects ToAPIs upload route and unauthorized access', async () => {
  const server = await startEditFixture()
  try {
    const unauthorized = await fetch(server.baseURL + '/models')
    assert.equal(unauthorized.status, 422)
    const wrong = await fetch(server.baseURL + '/uploads/images', { method: 'POST', headers: auth })
    assert.equal(wrong.status, 422)
    assert.deepEqual([server.state().badAuth, server.state().unexpected], [1, 1])
  } finally { await server.close() }
})
