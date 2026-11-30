/**
 * Generate electron-updater channel metadata (stable-linux.yml) for one packaged Linux AppImage.
 *
 * Scans the target unsigned-artifacts directory for the newest
 * `deepseek-harness-<version>-linux-x64-unsigned.AppImage`, computes its
 * base64 sha512 and byte size, and writes `stable-linux.yml` beside it in the
 * electron-builder metadata format electron-updater's AppImageUpdater parses.
 * Prints `key=value` lines on stdout for GitHub Actions `$GITHUB_OUTPUT`.
 */

import { createHash } from 'node:crypto'
import { readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const APP_ROOT = fileURLToPath(new URL('..', import.meta.url))
const BUILD_ROOT = join(APP_ROOT, '.desktop-build')

/** Collect every file under a directory recursively. */
function collect(directory, output) {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name)
    if (entry.isDirectory()) collect(path, output)
    else output.push(path)
  }
  return output
}

/** Parse the build version out of the artifact filename. */
function artifactVersion(filename) {
  const match = /^deepseek-harness-(.+)-linux-x86_64-unsigned\.AppImage$/u.exec(filename)
  if (match === null) throw new Error(`desktop channel: cannot parse version from ${filename}`)
  return match[1]
}

const appImages = collect(BUILD_ROOT, [])
  .filter(path => /^deepseek-harness-.+-linux-x86_64-unsigned\.AppImage$/u.test(basename(path)))
  .sort((left, right) => statSync(right).mtimeMs - statSync(left).mtimeMs)
if (appImages.length === 0) throw new Error('desktop channel: no packaged AppImage found under .desktop-build')

const appImage = appImages[0]
const name = basename(appImage)
const version = artifactVersion(name)
const contents = readFileSync(appImage)
const sha512 = createHash('sha512').update(contents).digest('base64')
const size = contents.length
const releaseDate = new Date().toISOString()
const channelFile = join(APP_ROOT, 'stable-linux.yml')

const metadata = [
  `version: ${version}`,
  'files:',
  `  - url: ${name}`,
  `    sha512: ${sha512}`,
  `    size: ${size}`,
  `path: ${name}`,
  `sha512: ${sha512}`,
  `releaseDate: '${releaseDate}'`,
  '',
].join('\n')

writeFileSync(channelFile, metadata)
console.log(`version=${version}`)
console.log(`appimage=${appImage}`)
console.log(`yml=${channelFile}`)
// Keep the human-readable summary off GITHUB_OUTPUT, which only accepts key=value lines.
console.error(`desktop channel: ${name} ${size} bytes -> ${channelFile}`)
