/** Desktop client identity for one Platform account call. */
import type { DesktopClientPlatform } from '@deepseek-ai/dsh-deepseek-account/client-metadata'
import type { AccountClientMetadata } from '@deepseek-ai/dsh-deepseek-account/types'

/**
 * Name the operating system this Desktop build reports to Platform.
 * @param platform - Node platform name, defaulting to `process.platform`.
 * @returns the matching desktop client platform.
 * @throws Error on an operating system Desktop does not ship for, instead of reporting another one.
 */
export function desktopClientPlatform(platform: NodeJS.Platform = process.platform): DesktopClientPlatform {
  if (platform === 'darwin' || platform === 'win32' || platform === 'linux') return platform
  throw new Error(`desktop account: unsupported platform ${platform}`)
}

/**
 * Read the client build version inlined by the Desktop build.
 * @returns the version embedded in this application build.
 * @throws Error when the build carries no client version, instead of reporting a guessed one.
 */
export function desktopClientVersion(): string {
  const version = process.env.DSH_CLIENT_VERSION
  if (version === undefined || version === '') {
    throw new Error('desktop account: this application build carries no DSH_CLIENT_VERSION')
  }
  return version
}

/**
 * Sample the Desktop client identity for one Platform request.
 * @param locale - current resolved Desktop language.
 * @returns this call's build version, the raw active language, and the UTC offset in whole seconds east.
 */
export function desktopClientMetadata(locale: string): AccountClientMetadata {
  return {
    version: desktopClientVersion(),
    locale,
    // Date.getTimezoneOffset reports minutes west of UTC; Platform wants seconds east.
    timezoneOffsetSeconds: -new Date().getTimezoneOffset() * 60,
  }
}
