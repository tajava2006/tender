import { expect, test } from 'bun:test'
import encodeQR from 'qr'
import { bunQrScanner } from '../../src/host/bun_assets'

type Frame = { width: number; height: number; data: Uint8ClampedArray }

// The bundle the desktop serves, run against a stand-in for the browser: a
// camera that shows nothing, then a code.
test('the bundled scanner reads a code off the camera and turns the camera off', async () => {
  const js = await bunQrScanner()
  const mod = (await import(`data:text/javascript;base64,${Buffer.from(js).toString('base64')}`)) as {
    scanQr(video: object, signal: AbortSignal): Promise<string>
  }

  const text = 'noffer1' + 'qpzry9x8gf2tvdw0'.repeat(14)
  const frames = [paint([[false]]), paint(encodeQR(text, 'raw', { border: 4 }))]
  let shown = -1
  let stopped = 0
  const g = globalThis as unknown as Record<string, unknown>
  const before = { document: g.document, mediaDevices: Object.getOwnPropertyDescriptor(navigator, 'mediaDevices') }
  g.document = {
    createElement: () => ({
      width: 0,
      height: 0,
      getContext: () => ({ drawImage: () => void shown++, getImageData: () => frames[Math.min(shown, 1)] }),
    }),
  }
  Object.defineProperty(navigator, 'mediaDevices', {
    configurable: true,
    value: { getUserMedia: async () => ({ getTracks: () => [{ stop: () => void stopped++ }] }) },
  })
  try {
    const video = { srcObject: null, videoWidth: SIDE, videoHeight: SIDE, play: async () => {} }
    expect(await mod.scanQr(video, new AbortController().signal)).toBe(text)
    expect(shown).toBe(1)
    expect(stopped).toBe(1)
    expect(video.srcObject).toBeNull()

    // Cancelled while the permission prompt was up: the camera that arrives late goes off too.
    const gone = new AbortController()
    gone.abort()
    await expect(mod.scanQr(video, gone.signal)).rejects.toThrow()
    expect(stopped).toBe(2)
  } finally {
    g.document = before.document
    if (before.mediaDevices) Object.defineProperty(navigator, 'mediaDevices', before.mediaDevices)
    else delete (navigator as unknown as Record<string, unknown>).mediaDevices
  }
})

const SIDE = 600
function paint(cells: boolean[][]): Frame {
  const data = new Uint8ClampedArray(SIDE * SIDE * 4).fill(255)
  for (let y = 0; y < SIDE; y++) {
    for (let x = 0; x < SIDE; x++) {
      const n = cells.length
      if (cells[Math.floor((y * n) / SIDE)]![Math.floor((x * n) / SIDE)]) data.fill(0, (y * SIDE + x) * 4, (y * SIDE + x) * 4 + 3)
    }
  }
  return { width: SIDE, height: SIDE, data }
}
