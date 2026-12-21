#!/usr/bin/env node
/**
 * npm run bench:agent / bench:compare launcher.
 *
 * Resolves a Python interpreter that has the project GIS dependencies and
 * opengis_backend importable (never hard-code a machine path), then runs the
 * benchmark CLI from the repository root.
 */
import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { homedir, platform } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const repoRoot = resolve(here, '../..')
const which = process.argv[2] === 'compare' ? 'compare' : 'agent'
const rest = process.argv.slice(3)

function candidates() {
  const list = []
  if (process.env.OPENGIS_PYTHON) list.push(process.env.OPENGIS_PYTHON)
  if (platform() === 'win32') {
    list.push(join(repoRoot, 'python-backend/.venv/Scripts/python.exe'))
    if (process.env.APPDATA) {
      list.push(join(process.env.APPDATA, 'opengis/venv/Scripts/python.exe'))
    }
    list.push('python')
    list.push('python3')
  } else {
    list.push(join(repoRoot, 'python-backend/.venv/bin/python'))
    if (platform() === 'darwin') {
      list.push(join(homedir(), 'Library/Application Support/opengis/venv/bin/python'))
    } else {
      list.push(join(homedir(), '.config/opengis/venv/bin/python'))
    }
    list.push('python3')
    list.push('python')
  }
  return list
}

function probe(candidate, needsGis) {
  const probeCode = needsGis
    ? 'import geopandas, rasterio, fiona, shapely, pyproj, opengis_backend'
    : 'import json, pathlib'
  try {
    const result = spawnSync(candidate, ['-c', probeCode], {
      cwd: repoRoot,
      env: {
        ...process.env,
        PYTHONPATH: [repoRoot, join(repoRoot, 'python-backend'), process.env.PYTHONPATH]
          .filter(Boolean).join(platform() === 'win32' ? ';' : ':'),
      },
      encoding: 'utf8',
      timeout: 30000,
    })
    return result.status === 0
  } catch {
    return false
  }
}

const needsGis = which === 'agent'
let python = null
for (const candidate of candidates()) {
  if (candidate.includes('/') && !existsSync(candidate)) continue
  if (probe(candidate, needsGis)) {
    python = candidate
    break
  }
}
if (!python) {
  console.error('bench: no Python interpreter with project dependencies was found.')
  console.error('Set OPENGIS_PYTHON to the interpreter of a venv with the python-backend deps installed.')
  process.exit(2)
}

const script = join(here, 'runner', which === 'compare' ? 'compare.py' : 'cli.py')
const env = {
  ...process.env,
  PYTHONPATH: [repoRoot, join(repoRoot, 'python-backend'), process.env.PYTHONPATH]
    .filter(Boolean).join(platform() === 'win32' ? ';' : ':'),
}
const result = spawnSync(python, [script, ...rest], { cwd: repoRoot, env, stdio: 'inherit' })
process.exit(result.status ?? 2)
