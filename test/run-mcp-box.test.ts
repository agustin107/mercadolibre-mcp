// Tests of scripts/run-mcp-box.sh, the box launcher that keeps the connector on
// the latest origin/main. Each test builds throwaway git repos (a bare "remote"
// and a "box" clone) under os.tmpdir() and swaps npm for a fake that "builds"
// a tiny dist/index.js, so nothing here touches the real checkout or network.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const LAUNCHER = resolve('scripts/run-mcp-box.sh')
const GITIGNORE = resolve('.gitignore')
const REAL_GIT = execFileSync('bash', ['-c', 'command -v git'], { encoding: 'utf8' }).trim()
const TOKEN = 'tok-SECRETO-launcher-123'

const FAKE_NPM = `#!/usr/bin/env bash
echo "fake npm $*"            # ruido en stdout: el lanzador no debe dejarlo pasar
echo "$PWD $*" >> "$FAKE_NPM_LOG"
case "$1" in
  ci) mkdir -p node_modules/fake ;;
  run)
    [ -f src/fail ] && { echo "tsc: error" >&2; exit 2; }
    sleep "\${FAKE_BUILD_SLEEP:-0}"
    out="$5"; mkdir -p "$out"
    v="$(cat src/version.txt)"
    cat > "$out/index.js" <<JS
const sleep = Number(process.env.FAKE_NODE_SLEEP || 0)
process.stdout.write(JSON.stringify({ version: '$v', motor: process.env.KITMAQ_ESCRITURAS_MOTOR ?? null,
  gh: process.env.ML_MCP_GITHUB_TOKEN ?? null, envFile: process.env.ML_ENV_FILE, access: process.env.ML_ACCESS_TOKEN }) + '\\n')
setTimeout(() => {}, sleep * 1000)
JS
    ;;
esac
`

// Wraps git to record, for every fetch, whether the auth header came through the
// environment (never argv) — without ever logging the header value.
const FAKE_GIT = `#!/usr/bin/env bash
if [ "$1" = fetch ]; then
  auth=no
  for i in $(seq 0 $(( \${GIT_CONFIG_COUNT:-0} - 1 ))); do
    k="GIT_CONFIG_KEY_$i"; v="GIT_CONFIG_VALUE_$i"
    if [ "\${!k}" = "http.https://github.com/.extraheader" ] && [[ "\${!v}" == "Authorization: Basic "* ]]; then auth=env; fi
  done
  case "$*" in *${TOKEN}*) auth=ARGV ;; esac
  echo "fetch auth=$auth" >> "$FAKE_GIT_LOG"
fi
exec ${REAL_GIT} "$@"
`

interface Sandbox {
  dir: string
  work: string
  remote: string
  box: string
  env: NodeJS.ProcessEnv
  npmLog: string
  gitLog: string
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync(REAL_GIT, ['-c', 'commit.gpgsign=false', ...args], {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' },
  }).trim()
}

function commit(sb: Sandbox, msg: string, files: Record<string, string | null>): string {
  for (const [name, content] of Object.entries(files)) {
    const p = join(sb.work, name)
    if (content === null) rmSync(p, { force: true })
    else {
      mkdirSync(join(p, '..'), { recursive: true })
      writeFileSync(p, content)
    }
  }
  git(sb.work, 'add', '-A')
  git(sb.work, 'commit', '-q', '-m', msg)
  git(sb.work, 'push', '-q', 'origin', 'HEAD:main')
  return git(sb.work, 'rev-parse', 'HEAD')
}

function sandbox(envLocal = 'ML_ACCESS_TOKEN=APP_USR-local\nML_REFRESH_TOKEN=TG-local\n'): Sandbox {
  const dir = mkdtempSync(join(tmpdir(), 'ml-launcher-test-'))
  const bin = join(dir, 'bin')
  mkdirSync(bin)
  writeFileSync(join(bin, 'npm'), FAKE_NPM)
  writeFileSync(join(bin, 'git'), FAKE_GIT)
  chmodSync(join(bin, 'npm'), 0o755)
  chmodSync(join(bin, 'git'), 0o755)

  const remote = join(dir, 'remote.git')
  const work = join(dir, 'work')
  git(dir, 'init', '-q', '--bare', '-b', 'main', remote)
  git(dir, 'clone', '-q', remote, work)
  const sb: Sandbox = {
    dir, work, remote, box: join(dir, 'box'),
    npmLog: join(dir, 'npm.log'), gitLog: join(dir, 'git.log'),
    env: {},
  }
  mkdirSync(join(work, 'scripts'))
  copyFileSync(LAUNCHER, join(work, 'scripts/run-mcp-box.sh'))
  chmodSync(join(work, 'scripts/run-mcp-box.sh'), 0o755)
  copyFileSync(GITIGNORE, join(work, '.gitignore'))
  commit(sb, 'v1', {
    'package.json': '{"name":"fake"}\n',
    'package-lock.json': '{"lockfileVersion":3}\n',
    'src/version.txt': 'v1',
  })
  git(dir, 'clone', '-q', remote, sb.box)
  writeFileSync(join(sb.box, '.env.local'), envLocal)
  mkdirSync(join(sb.box, 'node_modules')) // the box already has its dependencies installed

  const env: NodeJS.ProcessEnv = { ...process.env, PATH: `${bin}:${process.env.PATH}`, FAKE_NPM_LOG: sb.npmLog, FAKE_GIT_LOG: sb.gitLog }
  for (const k of Object.keys(env)) if (k.startsWith('ML_') || k === 'KITMAQ_ESCRITURAS_MOTOR') delete env[k]
  sb.env = env
  return sb
}

interface Run { code: number | null; stdout: string; stderr: string; out: Record<string, unknown> }

function parse(stdout: string): Record<string, unknown> {
  const lines = stdout.split('\n').filter(Boolean)
  assert.equal(lines.length, 1, `stdout must carry only the server's output, got: ${JSON.stringify(stdout)}`)
  return JSON.parse(lines[0])
}

function launch(sb: Sandbox, extra: NodeJS.ProcessEnv = {}): Run {
  const r = spawnSync('bash', [join(sb.box, 'scripts/run-mcp-box.sh')], {
    cwd: sb.dir, env: { ...sb.env, ...extra }, encoding: 'utf8', input: '',
  })
  return { code: r.status, stdout: r.stdout, stderr: r.stderr, out: r.status === 0 ? parse(r.stdout) : {} }
}

function launchAsync(sb: Sandbox, extra: NodeJS.ProcessEnv = {}): Promise<Run> {
  return new Promise((done) => {
    const p = spawn('bash', [join(sb.box, 'scripts/run-mcp-box.sh')], { cwd: sb.dir, env: { ...sb.env, ...extra } })
    let stdout = ''
    let stderr = ''
    p.stdout.on('data', (d) => { stdout += d })
    p.stderr.on('data', (d) => { stderr += d })
    p.stdin.end()
    p.on('close', (code) => done({ code, stdout, stderr, out: code === 0 ? parse(stdout) : {} }))
  })
}

const npmCalls = (sb: Sandbox, verb: string) =>
  existsSync(sb.npmLog) ? readFileSync(sb.npmLog, 'utf8').split('\n').filter((l) => l.split(' ')[1] === verb).length : 0
const head = (sb: Sandbox) => git(sb.box, 'rev-parse', 'HEAD')

test('first launch builds dist and runs it, with nothing but the server on stdout', () => {
  const sb = sandbox()
  const r = launch(sb)
  assert.equal(r.code, 0, r.stderr)
  assert.equal(r.out.version, 'v1')
  assert.equal(r.out.access, 'APP_USR-local')
  assert.equal(r.out.envFile, join(sb.box, '.env.local'))
  assert.equal(readFileSync(join(sb.box, 'dist/.build-commit'), 'utf8').trim(), head(sb))
  assert.match(r.stderr, /\[ml-mcp\] boot root=/)
  assert.equal(npmCalls(sb, 'run'), 1)
})

test('updates to the new origin/main, rebuilds, and keeps .env.local and ignored files', () => {
  const sb = sandbox('ML_ACCESS_TOKEN=APP_USR-keep\nKITMAQ_ESCRITURAS_MOTOR=permitir\n')
  launch(sb)
  writeFileSync(join(sb.box, '.env.extra'), 'local')
  const envBefore = readFileSync(join(sb.box, '.env.local'), 'utf8')
  const v2 = commit(sb, 'v2', { 'src/version.txt': 'v2' })

  const r = launch(sb)
  assert.equal(r.code, 0, r.stderr)
  assert.equal(head(sb), v2)
  assert.equal(r.out.version, 'v2')
  assert.equal(r.out.motor, 'permitir', 'KITMAQ_ESCRITURAS_MOTOR from .env.local reaches the server untouched')
  assert.equal(readFileSync(join(sb.box, '.env.local'), 'utf8'), envBefore)
  assert.equal(readFileSync(join(sb.box, '.env.extra'), 'utf8'), 'local')
  assert.ok(existsSync(join(sb.box, 'dist-prev/index.js')), 'previous dist kept for rollback')
  assert.equal(git(sb.box, 'status', '--porcelain'), '', 'launcher state stays out of git status')
  assert.equal(npmCalls(sb, 'ci'), 0, 'lockfile unchanged: no npm ci')
})

test('a hand-built dist from before the launcher is adopted while the code stays the same', () => {
  const sb = sandbox()
  mkdirSync(join(sb.box, 'dist'))
  writeFileSync(join(sb.box, 'dist/index.js'), "process.stdout.write(JSON.stringify({ version: 'manual' }) + '\\n')\n")
  const r = launch(sb)
  assert.equal(r.out.version, 'manual')
  assert.equal(npmCalls(sb, 'run'), 0)
  assert.equal(readFileSync(join(sb.box, 'dist/.build-commit'), 'utf8').trim(), head(sb))
  commit(sb, 'v2', { 'src/version.txt': 'v2' })
  assert.equal(launch(sb).out.version, 'v2')
})

test('a launch with nothing new does not rebuild', () => {
  const sb = sandbox()
  launch(sb)
  const r = launch(sb)
  assert.equal(r.out.version, 'v1')
  assert.equal(npmCalls(sb, 'run'), 1)
})

test('if fetch fails it keeps running the last good dist and warns on stderr only', () => {
  const sb = sandbox()
  launch(sb)
  commit(sb, 'v2', { 'src/version.txt': 'v2' })
  git(sb.box, 'remote', 'set-url', 'origin', join(sb.dir, 'no-such-remote.git'))
  const r = launch(sb)
  assert.equal(r.code, 0, r.stderr)
  assert.equal(r.out.version, 'v1')
  assert.match(r.stderr, /git fetch origin main falló/)
})

test('if the build fails it keeps the old dist and does not retry the same commit', () => {
  const sb = sandbox()
  launch(sb)
  const bad = commit(sb, 'broken', { 'src/version.txt': 'v2', 'src/fail': 'x' })
  const r = launch(sb)
  assert.equal(r.code, 0, r.stderr)
  assert.equal(r.out.version, 'v1')
  assert.equal(head(sb), bad)
  assert.match(r.stderr, /npm run build falló/)
  assert.equal(readFileSync(join(sb.box, '.launcher/build-failed'), 'utf8').trim(), bad)

  const again = launch(sb)
  assert.equal(again.out.version, 'v1')
  assert.match(again.stderr, /ya falló antes/)
  assert.equal(npmCalls(sb, 'run'), 2, 'the failing commit is built once, not on every session')

  commit(sb, 'fixed', { 'src/version.txt': 'v3', 'src/fail': null })
  assert.equal(launch(sb).out.version, 'v3')
  assert.ok(!existsSync(join(sb.box, '.launcher/build-failed')))
})

test('a changed package-lock runs npm ci into a temp dir and swaps node_modules', () => {
  const sb = sandbox()
  launch(sb) // the existing node_modules is adopted (marker written), no ci
  assert.equal(npmCalls(sb, 'ci'), 0)
  commit(sb, 'deps', { 'package-lock.json': '{"lockfileVersion":3,"x":1}\n', 'src/version.txt': 'v2' })
  const r = launch(sb)
  assert.equal(r.out.version, 'v2')
  assert.equal(npmCalls(sb, 'ci'), 1)
  assert.ok(existsSync(join(sb.box, 'node_modules/fake')))
  assert.ok(existsSync(join(sb.box, 'node_modules-prev')))
  assert.deepEqual(readdirSync(sb.box).filter((f) => f.startsWith('.tmp')), [], 'no temp dirs left behind')
})

test('the token goes to git only via the environment: never .git/config, output, or the server', () => {
  const sb = sandbox(`ML_ACCESS_TOKEN=a\nML_MCP_GITHUB_TOKEN=${TOKEN}\n`)
  commit(sb, 'v2', { 'src/version.txt': 'v2' })
  const r = launch(sb)
  assert.equal(r.code, 0, r.stderr)
  assert.equal(r.out.version, 'v2')
  assert.equal(npmCalls(sb, 'ci'), 0)
  assert.equal(r.out.gh, null, 'the server never sees the GitHub token')
  assert.match(readFileSync(sb.gitLog, 'utf8'), /fetch auth=env/)
  assert.doesNotMatch(readFileSync(sb.gitLog, 'utf8'), /ARGV/)
  const b64 = Buffer.from(`x-access-token:${TOKEN}`).toString('base64')
  for (const text of [r.stdout, r.stderr, readFileSync(join(sb.box, '.git/config'), 'utf8')]) {
    assert.ok(!text.includes(TOKEN) && !text.includes(b64))
  }
})

test('ML_MCP_AUTOUPDATE=0 runs the current dist without touching the code', () => {
  const sb = sandbox()
  launch(sb)
  const v1 = head(sb)
  const fetchesBefore = readFileSync(sb.gitLog, 'utf8')
  commit(sb, 'v2', { 'src/version.txt': 'v2' })
  const r = launch(sb, { ML_MCP_AUTOUPDATE: '0' })
  assert.equal(r.out.version, 'v1')
  assert.equal(head(sb), v1)
  assert.equal(readFileSync(sb.gitLog, 'utf8'), fetchesBefore, 'no fetch at all')
})

test('ML_MCP_PIN rolls back to a commit, and refuses one without the launcher', () => {
  const sb = sandbox()
  const v1 = git(sb.work, 'rev-parse', 'HEAD')
  commit(sb, 'v2', { 'src/version.txt': 'v2' })
  assert.equal(launch(sb).out.version, 'v2')

  const pinned = launch(sb, { ML_MCP_PIN: v1 })
  assert.equal(pinned.out.version, 'v1')
  assert.equal(head(sb), v1)

  const noLauncher = commit(sb, 'drop launcher', { 'scripts/run-mcp-box.sh': null, 'src/version.txt': 'v9' })
  const r = launch(sb, { ML_MCP_PIN: noLauncher })
  assert.equal(r.code, 0, r.stderr)
  assert.equal(r.out.version, 'v1')
  assert.match(r.stderr, /no trae scripts\/run-mcp-box.sh/)
  assert.ok(existsSync(join(sb.box, 'scripts/run-mcp-box.sh')))
})

test('local edits to tracked files are saved and the update is skipped', () => {
  const sb = sandbox()
  launch(sb)
  writeFileSync(join(sb.box, 'src/version.txt'), 'hand-edit')
  commit(sb, 'v2', { 'src/version.txt': 'v2' })
  const r = launch(sb)
  assert.equal(r.out.version, 'v1')
  assert.match(r.stderr, /cambios locales/)
  assert.equal(readFileSync(join(sb.box, 'src/version.txt'), 'utf8'), 'hand-edit')
  assert.ok(readdirSync(join(sb.box, '.launcher')).some((f) => f.startsWith('cambios-locales-')))
})

test('sessions starting together build once, and a running server does not hold the lock', async () => {
  const sb = sandbox()
  launch(sb)
  commit(sb, 'v2', { 'src/version.txt': 'v2' })
  const runs = await Promise.all([1, 2, 3].map(() => launchAsync(sb, { FAKE_BUILD_SLEEP: '1' })))
  for (const r of runs) {
    assert.equal(r.code, 0, r.stderr)
    assert.equal(r.out.version, 'v2')
  }
  assert.equal(npmCalls(sb, 'run'), 2, 'v1 once, v2 once')

  const longLived = launchAsync(sb, { FAKE_NODE_SLEEP: '4' })
  await new Promise((r) => setTimeout(r, 1000))
  const t0 = Date.now()
  const second = launch(sb, { ML_MCP_LOCK_WAIT: '2' })
  assert.ok(Date.now() - t0 < 1900, 'the second session must not wait for the first server')
  assert.doesNotMatch(second.stderr, /tiene el lock/)
  assert.equal((await longLived).out.version, 'v2')
})

test('a missing env file still stops the launch, as before', () => {
  const sb = sandbox()
  rmSync(join(sb.box, '.env.local'))
  const r = launch(sb)
  assert.equal(r.code, 1)
  assert.equal(r.stdout, '')
  assert.match(r.stderr, /missing/)
})
