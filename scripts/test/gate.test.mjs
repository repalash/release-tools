import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import {createHash} from 'node:crypto'
import {execFile, execFileSync} from 'node:child_process'
import {fileURLToPath} from 'node:url'
import {gateUrl, npmRequest, runsOnInstall, takeBuild} from '../gate.mjs'

const dir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'gate-test-'))
const sha = b => createHash('sha256').update(b).digest('hex')
const serve = async (t, on) => { const s = http.createServer(async (q, r) => { let b = ''; for await (const c of q) b += c; on(q, r, b) }).listen(0); await new Promise(r => s.once('listening', r)); t.after(() => s.close()); return `http://localhost:${s.address().port}` }
const pkg = (name, more = {}) => ({name, version: '1.1.0', dir: `packages/${name}`, tarball: `${name}-1.1.0.tgz`, previousTag: `${name}-1.0.0`, commits: ['abc1234 Fix'], changelog: '', runtimeDeps: [], internalDeps: [], ...more})
const tgz = (file, manifest, more = {}) => { const d = dir(); fs.mkdirSync(`${d}/package/src`, {recursive: true}); fs.writeFileSync(`${d}/package/package.json`, JSON.stringify(manifest)); for (const [n, b] of Object.entries(more)) fs.writeFileSync(`${d}/package/${n}`, b); execFileSync('tar', ['-czf', file, 'package'], {cwd: d}) }
const built = (...names) => { const d = dir(); for (const n of names) tgz(path.join(d, `${n}-1.1.0.tgz`), {name: n}); return d }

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
    const seen = [], url = await serve(t, (q, r, b) => {
        if (q.url.startsWith('/token')) return r.end(JSON.stringify({value: `jwt-for-${new URL(q.url, 'http://x').searchParams.get('audience')}`}))
        seen.push([q.url, q.headers.authorization, JSON.parse(b)])
        if (q.url.endsWith('/end')) { r.statusCode = 409; return r.end('{"error":"This release is rejected, not approved."}') }
        if (q.url.endsWith('/start')) return r.end(JSON.stringify({name: 'x', version: '1', commit: 'd'.repeat(40), artifacts: {}, hashes: {}}))
        r.end('{"id":"0123456789ab","url":"https://gate/app/#/r/0123456789ab"}')
    })
    const env = {GATE_URL: url, ACTIONS_ID_TOKEN_REQUEST_URL: `${url}/token?x=1`, ACTIONS_ID_TOKEN_REQUEST_TOKEN: 't', REQUEST: '0123456789ab'}
    const ask = await run(['ask'], {...env, KIND: 'deploy', ENVIRONMENT: 'production'})
    assert.equal(ask.code, 0); assert.match(ask.out, /Waiting for approval::https:\/\/gate/)
    assert.deepEqual(seen[0], ['/api/requests', `Bearer jwt-for-${url}`, {kind: 'deploy', name: 'r', version: 'production', environment: 'production', dir: '.', hashes: {}}])
    const start = await run(['start', '--out', dir()], env); assert.equal(start.code, 1); assert.match(start.out, /approved was dddd/)
    const end = await run(['end', '--ok', 'true'], env); assert.equal(end.code, 1); assert.match(end.out, /::error::The gate said no: This release is rejected/)
    const none = await run(['ask'], {GATE_URL: url, KIND: 'deploy', ENVIRONMENT: 'p'}); assert.equal(none.code, 1); assert.match(none.out, /id-token: write/)
    assert.equal((await run(['start'], {...env, REQUEST: '../x'})).code, 1)
})

test('setup-gate.sh: the ruleset first, the reviewer last; stops for a repo whose ruleset fails', () => {
    const d = dir(), log = path.join(d, 'log')
    // gh and curl that write down each call; the environment starts with a branch in its list
    fs.writeFileSync(path.join(d, 'curl'), '#!/bin/sh\necho \'{"id":77,"slug":"my-gate"}\'\n', {mode: 0o755})
    fs.writeFileSync(path.join(d, 'gh'), `#!/bin/bash
m=GET; [ "$2" = -X ] && m=$3 && set -- "$1" "\${@:4}"
echo "$m $2" >> "${log}"
case "$m $2" in
  "GET repos/o/bad/rulesets"*|"GET repos/o/r/rulesets"*) echo '[]' ;;
  "POST repos/o/bad/rulesets") exit 1 ;;
  "POST repos/o/r/rulesets") cat > "${d}/ruleset" ;;
  "GET repos/o/r/environments/npm-publish") echo '{"protection_rules":[{"type":"required_reviewers","reviewers":[{"type":"User","reviewer":{"id":9}}]}]}' ;;
  "PUT repos/o/r/environments/npm-publish") jq -c . >> "${d}/environment" ;;
  "GET "*deployment-branch-policies*) if grep -q "POST.*policies" "${log}"; then echo '{"branch_policies":[{"id":2,"name":"approved/*","type":"tag"}]}'; else echo '{"branch_policies":[{"id":1,"name":"main","type":"branch"}]}'; fi ;;
esac
`, {mode: 0o755})
    const sh = fileURLToPath(new URL('../setup-gate.sh', import.meta.url)), go = (...a) => { try { return [0, execFileSync('bash', [sh, '--skip-trust', 'https://gate.example.com/', ...a], {encoding: 'utf8', env: {PATH: `${d}:${process.env.PATH}`}})] } catch (e) { return [e.status, e.stdout] } }
    const [code, out] = go('o/r:publish.yml:kit')
    assert.equal(code, 0, out); assert.match(out, /npm trust github kit --file publish\.yml --repo o\/r --env npm-publish --allow-publish/)
    assert.deepEqual(fs.readFileSync(log, 'utf8').trim().split('\n').map(l => l.replace('?per_page=100', '')), ['GET repos/o/r/rulesets', 'POST repos/o/r/rulesets', 'GET repos/o/r/environments/npm-publish', 'PUT repos/o/r/environments/npm-publish', 'GET repos/o/r/environments/npm-publish/deployment-branch-policies', 'DELETE repos/o/r/environments/npm-publish/deployment-branch-policies/1', 'POST repos/o/r/environments/npm-publish/deployment-branch-policies', 'GET repos/o/r/environments/npm-publish/deployment-branch-policies', 'PUT repos/o/r/environments/npm-publish'])
    const rules = JSON.parse(fs.readFileSync(path.join(d, 'ruleset')))
    assert.deepEqual([rules.bypass_actors, rules.rules.map(x => x.type)], [[{actor_id: 77, actor_type: 'Integration', bypass_mode: 'always'}], ['creation', 'update', 'deletion']])
    // the reviewer stays while the branch is still let in
    assert.deepEqual(fs.readFileSync(path.join(d, 'environment'), 'utf8').trim().split('\n').map(JSON.parse), [[{type: 'User', id: 9}], []].map(reviewers => ({reviewers, deployment_branch_policy: {protected_branches: false, custom_branch_policies: true}})))
    fs.writeFileSync(log, '')
    const bad = go('o/bad:publish.yml:kit'); assert.equal(bad[0], 1); assert.doesNotMatch(fs.readFileSync(log, 'utf8'), /environments/)
})
