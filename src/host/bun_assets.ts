import { join } from 'node:path'

// Bundled on the first scan rather than at install: the desktop runs from
// source, with no build step of its own.
let scanner: Promise<string> | null = null

/** Platform.qrScanner for the desktop: src/web/client/qr_scan.ts as one script. */
export function bunQrScanner(): Promise<string> {
  scanner ??= bundle(join(import.meta.dir, '../web/client/qr_scan.ts')).catch((err: unknown) => {
    scanner = null
    throw err
  })
  return scanner
}

async function bundle(entry: string): Promise<string> {
  const result = await Bun.build({ entrypoints: [entry], target: 'browser', format: 'esm' })
  return result.outputs[0]!.text()
}
