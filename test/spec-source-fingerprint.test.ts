import { execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, writeFileSync, renameSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { afterEach, beforeEach, describe, it, expect } from 'vitest'
import { sameEvidenceSource } from '../scripts/spec-source-fingerprint.mjs'

describe('G1 evidence is bound to the complete source candidate', () => {
  let root: string
  let sha: string
  function git(...args: string[]): string {
    return execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore','pipe','pipe'] })
  }
  function put(path: string, value: string): void {
    mkdirSync(join(root, path, '..'), { recursive: true })
    writeFileSync(join(root, path), value)
  }
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'fc-g1-source-'))
    git('init')
    put('resources/engine.py', 'original\n')
    put('docs/spec-inventory.json', '{}\n')
    git('add', '.')
    git('-c', 'user.name=Canvas QA', '-c', 'user.email=qa@example.invalid', 'commit', '-m', 'fixture')
    sha = git('rev-parse', 'HEAD').trim()
  })
  afterEach(() => rmSync(root, { recursive: true, force: true }))
  it('admits only the recorder projection, receipt and inventory as a descendant of the clean source', () => {
    expect(sameEvidenceSource(git, sha)).toBe(true)
    put('docs/spec-evidence/0123456789ab-20261227065539971/named-assertions.json', '{}\n')
    put('docs/spec-evidence/0123456789ab-20261227065539971/receipt.json', '{}\n')
    put('docs/spec-inventory.json', '{"v":1}\n')
    git('add', '.')
    git('-c', 'user.name=Canvas QA', '-c', 'user.email=qa@example.invalid', 'commit', '-m', 'receipts')
    expect(sameEvidenceSource(git, sha)).toBe(true)
  })
  it.each(['resources/engine.py','packages/my-adapter/index.ts','build/portable.config','tsconfig.node.json','fresh-runtime/entry.js','docs/spec-evidence/unreviewed.ts'])('rejects working-tree and indexed source drift: %s', (path) => {
    put(path, 'changed\n')
    expect(sameEvidenceSource(git, sha)).toBe(false)
    git('add', path)
    expect(sameEvidenceSource(git, sha)).toBe(false)
  })
  it('cannot disguise removal of existing production code by renaming it into an evidence path', () => {
    const target = 'docs/spec-evidence/0123456789ab-20261227065539971/receipt.json'
    mkdirSync(join(root, target, '..'), { recursive: true })
    renameSync(join(root, 'resources/engine.py'), join(root, target))
    git('add', '-A')
    expect(sameEvidenceSource(git, sha)).toBe(false)
  })
  it('fails closed if the git source proof cannot be read', () => {
    expect(sameEvidenceSource(() => undefined, sha)).toBe(false)
  })
})
