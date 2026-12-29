import { lstat, mkdir, mkdtemp, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type { generateWirePackage } from './wire'

const marker = '.nuxt-endpoints-generated'

// Stage siblings on the same filesystem, so readers never see a partially
// written package. Keep the previous generation until the new rename succeeds.
export async function publishWirePackage(
  dir: string,
  files: ReturnType<typeof generateWirePackage>,
) {
  const parent = dirname(dir)
  await mkdir(parent, { recursive: true })
  const temp = await mkdtemp(join(parent, '.nuxt-endpoints-'))
  const next = join(temp, 'next')
  const previous = join(temp, 'previous')
  let backedUp = false
  try {
    await mkdir(next)
    for (const [name, contents] of Object.entries(files))
      await writeFile(join(next, name), contents)
    await writeFile(join(next, marker), '1\n')
    const existing = await lstat(dir).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error
    })
    if (existing) {
      const entries = existing.isDirectory() ? await readdir(dir, { withFileTypes: true }) : []
      if (
        !existing.isDirectory() ||
        (entries.length &&
          (!entries.some((e) => e.name === marker) ||
            entries.some(
              (e) => !e.isFile() || (e.name !== marker && !Object.hasOwn(files, e.name)),
            )))
      )
        throw new TypeError('Use an empty, dedicated outputDir for contractExport')
      await rename(dir, previous)
      backedUp = true
    }
    try {
      await rename(next, dir)
    } catch (error) {
      if (backedUp) {
        await rename(previous, dir)
        backedUp = false
      }
      throw error
    }
    backedUp = false
  } finally {
    // If rollback itself failed, retain the backup for recovery.
    if (!backedUp) await rm(temp, { recursive: true, force: true })
  }
}
