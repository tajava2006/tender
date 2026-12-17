// The Send tab's QR reader, the one script of the UI that is bundled: the
// page imports it from /assets/qr-scan.js when Scan is pressed. Each host
// builds it its own way (Platform.qrScanner). It only turns camera frames
// into text; what the text means is the server's business (destination.ts).
import decodeQR from 'qr/decode.js'

// The page's globals, typed by hand: the project's types carry no DOM lib.
interface MediaStreamLike {
  getTracks(): { stop(): void }[]
}
interface Video {
  srcObject: MediaStreamLike | null
  videoWidth: number
  videoHeight: number
  play(): Promise<void>
}
interface Context2D {
  drawImage(src: Video, sx: number, sy: number, sw: number, sh: number, x: number, y: number, w: number, h: number): void
  getImageData(x: number, y: number, w: number, h: number): { width: number; height: number; data: Uint8ClampedArray }
}
const page = globalThis as unknown as {
  navigator: { mediaDevices?: { getUserMedia(constraints: object): Promise<MediaStreamLike> } }
  document: {
    createElement(tag: 'canvas'): {
      width: number
      height: number
      getContext(kind: '2d', opts: { willReadFrequently: boolean }): Context2D | null
    }
  }
}

// Long invoices make dense codes (97 modules a side at 800 characters), so
// ask for more than the usual 640×480. A frame decodes in a few ms either way.
const CAMERA = { facingMode: 'environment', width: { ideal: 1920 }, height: { ideal: 1080 } }
// Between frames, for the page's own work: on Android this thread is also the
// one the engine's page runs on.
const FRAME_GAP_MS = 60

/**
 * Show the camera in `video` until a QR code is read, and return its text.
 * The camera is off again when this settles, abort included.
 */
export async function scanQr(video: Video, signal: AbortSignal): Promise<string> {
  const devices = page.navigator.mediaDevices
  if (!devices) throw new DOMException('no camera access in this browser', 'NotSupportedError')
  const stream = await devices.getUserMedia({ audio: false, video: CAMERA })
  try {
    signal.throwIfAborted()
    video.srcObject = stream
    await video.play()
    const canvas = page.document.createElement('canvas')
    const ctx = canvas.getContext('2d', { willReadFrequently: true })
    if (!ctx) throw new Error('no 2d canvas')
    for (;;) {
      signal.throwIfAborted()
      // The centre square, which is what the preview shows (object-fit: cover).
      const { videoWidth: w, videoHeight: h } = video
      const side = Math.min(w, h)
      if (side > 0) {
        if (canvas.width !== side) canvas.width = canvas.height = side
        ctx.drawImage(video, (w - side) >> 1, (h - side) >> 1, side, side, 0, 0, side, side)
        const text = decodeFrame(ctx.getImageData(0, 0, side, side))
        if (text) return text
      }
      await new Promise((r) => setTimeout(r, FRAME_GAP_MS))
    }
  } finally {
    for (const track of stream.getTracks()) track.stop()
    video.srcObject = null
  }
}

function decodeFrame(frame: { width: number; height: number; data: Uint8ClampedArray }): string | null {
  try {
    return decodeQR(frame)
  } catch {
    return null // no code in this frame, or one it can't read yet
  }
}
