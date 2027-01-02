// Run from the property checkout after npm ci and npm run build. No live credentials.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomBytes, randomUUID } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const local = fileURLToPath(new URL('.', import.meta.url))
const client = resolve(process.env.WL_PUSH_PRISMA_CLIENT || 'node_modules/.prisma/client/index.js')
assert(existsSync(client), 'Build the property Prisma client first')
assert(!process.env.DOCKER_HOST, 'Use local Docker')
const docker = (args, env = {}) => execFileSync('docker', args, {
  encoding: 'utf8', windowsHide: true, timeout: 125000, stdio: 'pipe', env: { ...process.env, ...env }
}).trim()
const host = docker(['context','inspect','--format','{{.Endpoints.docker.Host}}'])
assert(['unix:///var/run/docker.sock','npipe:////./pipe/dockerDesktopLinuxEngine','npipe:////./pipe/docker_engine'].includes(host))
const db = 'wl_push_test_' + randomUUID().replaceAll('-', '')
const secret = () => randomBytes(24).toString('hex')
const password = secret()
let id, stage = 'container startup'
try {
  id = docker(['run','--rm','--detach','--pull=never','--name',db,
    '--tmpfs','/var/lib/mysql:rw,size=768m','-p','127.0.0.1::3306',
    '-e','MYSQL_USER','-e','MYSQL_PASSWORD','-e','MYSQL_DATABASE','-e','MYSQL_ROOT_PASSWORD','mysql:8.0'],
    { MYSQL_USER:'push_test', MYSQL_PASSWORD:password, MYSQL_DATABASE:db, MYSQL_ROOT_PASSWORD:secret() })
  assert.match(id,/^[a-f0-9]{64}$/)
  const port = docker(['port',id,'3306/tcp']).match(/^127\.0\.0\.1:(\d+)$/)?.[1]
  assert(port)
  stage = 'authenticated readiness'
  docker(['exec',id,'bash','-ec','for i in {1..120}; do if MYSQL_PWD="$MYSQL_PASSWORD" mysql --connect-timeout=2 -h127.0.0.1 -u"$MYSQL_USER" "$MYSQL_DATABASE" -e "SELECT 1" >/dev/null 2>&1; then exit 0; fi; sleep .5; done; exit 1'])
  console.log('Isolated MySQL 8.0 ready on loopback')
  const env = { WL_PUSH_TEST_DATABASE_URL:'mysql://push_test:'+password+'@127.0.0.1:'+port+'/'+db,
    WL_PUSH_PRISMA_CLIENT:client, NODE_ENV:'test', CHECKPOINT_DISABLE:'1', PRISMA_HIDE_UPDATE_MESSAGE:'1' }
  for (const k of ['SystemRoot','WINDIR','PATH','PATHEXT','COMSPEC','TEMP','TMP','USERPROFILE','APPDATA','LOCALAPPDATA','HOME'])
    if (process.env[k]) env[k] = process.env[k]
  const scripts = ['mysql-integration.mjs']
  if (process.argv.includes('--property')) scripts.push('property-integration.mjs')
  for (const script of scripts) {
    stage = script
    try {
      const result = execFileSync(process.execPath,[resolve(local, script)],{
        env,timeout:140000,encoding:'utf8',stdio:'pipe',windowsHide:true
      })
      console.log(result.split('\n').filter(l=>/^(PASS |PROPERTY_PUSH_PASS|MySQL 8 integration PASS)/.test(l)).join('\n'))
    } catch (e) {
      // Only report synthetic test markers and source coordinates. Never dump client configs.
      const msg = String(e.stderr || '').replaceAll(password,'[hidden]')
      console.error(String(e.stdout||'').split('\n').filter(l=>l.startsWith('PASS ')).join('\n').slice(-900))
      console.error(msg.split('\n').filter(l=>/Error:|Error \[|at .*\.mjs:|code:|^Message:|^\s*(?:actual|expected):|^FAIL |^\+ |^- /.test(l)).slice(0,14).join('\n').slice(-1550))
      throw Error('test failed')
    }
  }
  if(process.argv.includes('--property')) {
    stage='synthetic recovery'
    const script=readFileSync(resolve(local,'recovery-rehearsal.sh'),'utf8').replaceAll('\r','')
    const result=docker(['exec',id,'bash','-ec',script])
    assert(result.startsWith('PASS MySQL dump'))
    console.log(result)
  }
} catch {
  process.exitCode = 1
  console.error('Push integration failed at '+stage)
} finally {
  if (/^[a-f0-9]{64}$/.test(id || '')) {
    assert.equal(docker(['rm','-f',id]), id)
    console.log('Disposable database removed')
  }
}
