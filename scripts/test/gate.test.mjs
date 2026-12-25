import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import {createHash} from 'node:crypto'
import {execFile, execFileSync} from 'node:child_process'
import {fileURLToPath} from 'node:url'
import {checkBuild, gateUrl, manifestOf, npmRequest, runsOnInstall, takeBuild} from '../gate.mjs'

const dir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'gate-test-'))
const sha = b => createHash('sha256').update(b).digest('hex')
const serve = async (t, on) => { const s = http.createServer(async (q, r) => { let b = ''; for await (const c of q) b += c; on(q, r, b) }).listen(0); await new Promise(r => s.once('listening', r)); t.after(() => s.close()); return `http://localhost:${s.address().port}` }
const pkg = (name, more = {}) => ({name, version: '1.1.0', dir: `packages/${name}`, tarball: `${name}-1.1.0.tgz`, previousTag: `${name}-1.0.0`, commits: ['abc1234 Fix'], changelog: '', runtimeDeps: [], internalDeps: [], ...more})
const tgz = (file, manifest, more = {}) => { const d = dir(); fs.mkdirSync(`${d}/package/src`, {recursive: true}); fs.writeFileSync(`${d}/package/package.json`, JSON.stringify(manifest)); for (const [n, b] of Object.entries(more)) fs.writeFileSync(`${d}/package/${n}`, b); execFileSync('tar', ['-czf', file, 'package'], {cwd: d}) }
const built = (...names) => { const d = dir(); for (const n of names) tgz(path.join(d, `${n}-1.1.0.tgz`), {name: n, version: '1.1.0'}); return d }

test('gateUrl: an https address, without a path', () => {
    assert.equal(gateUrl('https://gate.example.com/'), 'https://gate.example.com')
    for (const x of ['', 'gate.example.com', 'http://gate.example.com', 'https://gate.example.com/app']) assert.throws(() => gateUrl(x), /an address like/)
})

test('npmRequest: the packages, notes and hashes; a partial release says what is left out', () => {
    const f = path.join(dir(), 'release.json'); fs.writeFileSync(f, '{}')
    const d = built('a'), one = npmRequest({packages: [pkg('a', {changelog: '- New'})]}, {releaseFile: f, tarballsDir: d})
    assert.deepEqual(one.packages, [{name: 'a', version: '1.1.0', dir: 'packages/a', install: []}])
    assert.deepEqual([one.changelog, one.previous, one.size], ['- New', 'a-1.0.0', '1 kB packed'])
    assert.deepEqual(one.hashes, {'npm-release-tarballs/a-1.1.0.tgz': sha(fs.readFileSync(`${d}/a-1.1.0.tgz`)), 'npm-release-plan/release.json': sha('{}')})
    const two = npmRequest({packages: [pkg('a'), pkg('b'), pkg('c', {runtimeDeps: ['b']})]}, {releaseFile: f, tarballsDir: built('a', 'c'), partial: true})
    assert.deepEqual(two.packages.map(p => p.name), ['a'])
    assert.match(two.changelog, /Left out, not built:\*\* b \(not built\), c \(depends on b/)
    assert.throws(() => npmRequest({packages: [pkg('a')]}, {releaseFile: f, tarballsDir: built()}), /was not built/)
    // a build step that swaps the package inside the tarball
    const other = dir(); tgz(`${other}/a-1.1.0.tgz`, {name: 'b', version: '9.9.9'})
    assert.throws(() => npmRequest({packages: [pkg('a')]}, {releaseFile: f, tarballsDir: other}), /holds b@9\.9\.9, not a@1\.1\.0/)
})

test('manifestOf: a second package.json cannot hide, since npm drops the first folder of a path', () => {
    const d = dir(), f = `${d}/x.tgz`; for (const n of ['package', 'other']) { fs.mkdirSync(`${d}/${n}`); fs.writeFileSync(`${d}/${n}/package.json`, `{"name":"${n}"}`) }
    execFileSync('tar', ['-czf', f, 'package', 'other'], {cwd: d}); assert.throws(() => manifestOf(f), /2 package\.json files/)
    execFileSync('tar', ['-czf', f, '--transform', 's,^other/,package/./,', 'package/package.json', 'other/package.json'], {cwd: d}); assert.throws(() => manifestOf(f), /odd path|2 package/)
    execFileSync('tar', ['-czf', f, './package'], {cwd: d}); assert.equal(manifestOf(f).name, 'package')
})

test('runsOnInstall: what the packed package runs, whatever the repository says', () => {
    const f = path.join(dir(), 'x.tgz')
    tgz(f, {scripts: {postinstall: 'x', test: 'y'}}, {'binding.gyp': '{}'}); assert.deepEqual(runsOnInstall(f), ['postinstall', 'binding.gyp'])
    tgz(f, {scripts: {test: 'y'}}, {'src/package.json': '{"scripts":{"install":"x"}}', 'src/binding.gyp': ''}); assert.deepEqual(runsOnInstall(f), [])
})

test('takeBuild: exactly the approved files, or nothing is published', async t => {
    const zip = files => { const d = dir(); for (const [n, b] of Object.entries(files)) fs.writeFileSync(path.join(d, n), b); execFileSync('zip', ['-q', '-r', 'x.zip', '.'], {cwd: d}); return fs.readFileSync(path.join(d, 'x.zip')) }
    let body
    const url = await serve(t, (q, r) => r.end(body)), take = hashes => takeBuild({artifacts: {tar: `${url}/tar`}, hashes}, dir())
    body = zip({'a.tgz': 'A'})
    assert.deepEqual(await take({'tar/a.tgz': sha('A')}), ['tar/a.tgz'])
    await assert.rejects(take({'tar/a.tgz': sha('B')}), /not what was approved/)
    await assert.rejects(take({'tar/a.tgz': sha('A'), 'tar/b.tgz': sha('B')}), /b\.tgz is not/)
    body = zip({'a.tgz': 'A', 'extra.tgz': 'E'})
    await assert.rejects(take({'tar/a.tgz': sha('A')}), /extra\.tgz is not/)
})

const script = fileURLToPath(new URL('../gate.mjs', import.meta.url))
const run = (args, env) => new Promise(res => execFile('node', [script, ...args], {env: {PATH: process.env.PATH, GITHUB_REPOSITORY: 'o/r', GITHUB_SHA: 'c'.repeat(40), ...env}}, (e, out) => res({code: e?.code ?? 0, out})))
test('the calls: a token for this gate, and the gate’s own words when it refuses', async t => {
    const seen = [], out = path.join(dir(), 'out'), url = await serve(t, (q, r, b) => {
        if (q.url.startsWith('/token')) return r.end(JSON.stringify({value: `jwt-for-${new URL(q.url, 'http://x').searchParams.get('audience')}`}))
        seen.push([q.url, q.headers.authorization, JSON.parse(b)])
        if (q.url.endsWith('/end')) { r.statusCode = 409; return r.end('{"error":"This release is rejected, not approved."}') }
        if (q.url.endsWith('/tokens')) return r.end('{"tokens":{"CLOUDFLARE_API_TOKEN":"cf-secret"}}')
        if (q.url.endsWith('/start')) return r.end(JSON.stringify({name: 'x', version: '1', commit: 'd'.repeat(40), artifacts: {}, hashes: {}}))
        r.end('{"id":"0123456789ab","url":"https://gate/app/#/r/0123456789ab"}')
    })
    const env = {GATE_URL: url, ACTIONS_ID_TOKEN_REQUEST_URL: `${url}/token?x=1`, ACTIONS_ID_TOKEN_REQUEST_TOKEN: 't', REQUEST: '0123456789ab'}
    const ask = await run(['ask'], {...env, KIND: 'deploy', GITHUB_OUTPUT: out})
    assert.equal(ask.code, 0); assert.match(fs.readFileSync(out, 'utf8'), /request=0123456789ab/); assert.match(ask.out, /Waiting for approval::https:\/\/gate/)
    assert.deepEqual(seen[0], ['/api/requests', `Bearer jwt-for-${url}`, {kind: 'deploy', name: 'r', version: 'production', dir: '.', hashes: {}}])
    const start = await run(['start'], {...env, GITHUB_OUTPUT: out}); assert.equal(start.code, 0, start.out); assert.match(fs.readFileSync(out, 'utf8'), /commit=dddd/)
    const other = dir(); fs.mkdirSync(`${other}/tar`); fs.writeFileSync(`${other}/tar/x`, 'x')
    const wrong = await run(['start', '--in', other], env); assert.equal(wrong.code, 1); assert.match(wrong.out, /tar\/x is not what was approved/)
    assert.deepEqual(checkBuild({'tar/x': sha('x')}, other), ['tar/x'])
    const tokens = await run(['tokens'], {...env, GITHUB_ENV: out}); assert.match(tokens.out, /^::add-mask::cf-secret\nTokens: CLOUDFLARE_API_TOKEN\n$/); assert.match(fs.readFileSync(out, 'utf8'), /^CLOUDFLARE_API_TOKEN=cf-secret$/m)
    const end = await run(['end', '--ok', 'true'], env); assert.equal(end.code, 1); assert.match(end.out, /::error::The gate said no: This release is rejected/)
    const none = await run(['ask'], {GATE_URL: url, KIND: 'deploy'}); assert.equal(none.code, 1); assert.match(none.out, /id-token: write/)
    assert.equal((await run(['start'], {...env, REQUEST: '../x'})).code, 1)
})
