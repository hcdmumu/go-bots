import { accessSync, constants, realpathSync, statSync } from 'node:fs'
import { delimiter, isAbsolute, join, resolve } from 'node:path'

export const GIT_LOCATION = ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_INDEX_FILE'] as const

export function sameDirectory(left: string, right: string): boolean {
  const canonical = (path: string) => {
    try { return realpathSync(path) } catch { return resolve(path) }
  }
  return canonical(left) === canonical(right)
}

export function executable(name: string, path = process.env.PATH ?? '', exclude?: string): string {
  if (name.includes('/') && !isAbsolute(name)) {
    throw new Error(`${name} must be a command name or an absolute path`)
  }
  const candidates = isAbsolute(name)
    ? [name]
    : path
        .split(delimiter)
        .filter(dir => isAbsolute(dir) && !(exclude && sameDirectory(dir, exclude)))
        .map(dir => join(dir, name))
  for (const candidate of candidates) {
    try {
      if (statSync(candidate).isFile()) {
        accessSync(candidate, constants.X_OK)
        return candidate
      }
    } catch {
      // Try next PATH directory.
    }
  }
  throw new Error(`${name} is not an executable file${isAbsolute(name) ? '' : ' on PATH'}`)
}

export function tryExecutable(name: string, path = process.env.PATH ?? ''): string | undefined {
  try {
    return executable(name, path)
  } catch {
    return undefined
  }
}
