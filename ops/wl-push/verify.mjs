import { readFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import assert from 'node:assert/strict'
const root=dirname(fileURLToPath(import.meta.url))
const lines=readFileSync(join(root,'module.sha256'),'utf8').trimEnd().split(/\r?\n/)
const names=new Set()
for(const line of lines){
  const m=/^([0-9a-f]{64})  ([a-z0-9A-Z][a-zA-Z0-9._-]*)$/.exec(line)
  assert(m && !names.has(m[2]),'Invalid manifest')
  names.add(m[2])
  const content=readFileSync(join(root,m[2]),'utf8').replaceAll('\r\n','\n')
  assert.equal(createHash('sha256').update(content).digest('hex'),m[1],m[2])
}
for(const name of ['property.patch','upgrade.patch','property-host.cjs','mysql.sql','worker.cjs','recovery-rehearsal.sh','verify.mjs'])assert(names.has(name))
console.log('Verified '+names.size+' module files')
