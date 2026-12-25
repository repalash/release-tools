import {test} from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {execFile, execFileSync} from 'node:child_process'
import {promisify} from 'node:util'
import {PUBLISHED_TRAILER} from '../lib.mjs'

const script = path.join(import.meta.dirname, '..', 'publish.mjs')
const run = promisify(execFile)
const SHA = 'a'.repeat(40)

// A release of one package whose tarball is there, with `npm` and `gh` on PATH that log each call (its arguments, as
// JSON) and answer as `gh` says: `ref` is what `git/ref/tags/<tag>` prints ('' : no tag), `tagCommit` what the tag
// object `git/tags/<sha>` points to. npm: version 11.6.0, the package is not on npm, the publish works.
function fixture ({ref = '', tagCommit = ''} = {}) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'release-publish-'))
    const bin = path.join(dir, 'bin')
    const tarballs = path.join(dir, 'tarballs')
    fs.mkdirSync(bin)
    fs.mkdirSync(tarballs)
    fs.writeFileSync(path.join(tarballs, 'pkg-1.0.0.tgz'), '')
    const log = path.join(dir, 'calls')
    const stub = body => `#!/usr/bin/env node
const fs = require('fs'); const a = process.argv.slice(2)
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify([require('path').basename(process.argv[1]), ...a]) + '\\n')
${body}`
    fs.writeFileSync(path.join(bin, 'npm'), stub(`
if (a[0] === '--version') console.log('11.6.0')
else if (a[0] === 'view') { console.log('{"error":{"code":"E404"}}'); process.exit(1) }`), {mode: 0o755})
    fs.writeFileSync(path.join(bin, 'gh'), stub(`
const ref = ${JSON.stringify(ref)}, tagCommit = ${JSON.stringify(tagCommit)}
const url = a.find(x => x.startsWith('repos/')) || ''
if (a[0] === 'release' && a[1] === 'view') process.exit(1)
else if (/\\/git\\/ref\\/tags\\//.test(url)) { if (!ref) process.exit(1); console.log(ref) }
else if (/\\/git\\/tags\\/[0-9a-f]+$/.test(url)) console.log(tagCommit)
else if (/\\/git\\/tags$/.test(url)) console.log('${'b'.repeat(40)}')`), {mode: 0o755})
    const release = {repository: 'o/r', sha: SHA, runUrl: 'https://github.com/o/r/actions/runs/9', errors: [],
        packages: [{name: 'pkg', version: '1.0.0', dir: '.', tag: 'pkg-1.0.0', distTag: '', prerelease: false, tarball: 'pkg-1.0.0.tgz',
            previousTag: '', commits: [], changelog: 'Notes', internalDeps: [], runtimeDeps: []}]}
    const publish = async (...extra) => {
        const env = {PATH: `${bin}:${process.env.PATH}`, RELEASE: JSON.stringify(release), GITHUB_REPOSITORY: 'o/r', GITHUB_SHA: SHA}
        try {
            const {stdout} = await run(process.execPath, [script, '--tarballs', tarballs, ...extra], {env})
            return {code: 0, stdout}
        } catch (e) {
            return {code: e.code, stdout: e.stdout + e.stderr}
        }
    }
    const calls = () => fs.readFileSync(log, 'utf8').trim().split('\n').map(l => JSON.parse(l)).filter(c => c[0] === 'gh').map(c => c.slice(1))
    const field = (call, name) => call.find(x => x.startsWith(name + '='))?.slice(name.length + 1)
    return {dir, publish, calls, field}
}

test('a new release tag is annotated: its message says the version is published (check.mjs of a queued run reads it)', async () => {
    const f = fixture()
    try {
        const {code, stdout} = await f.publish()
        assert.equal(code, 0, stdout)
        const tagObject = f.calls().find(c => c.includes('repos/o/r/git/tags'))
        assert.ok(tagObject, 'a tag object is made')
        assert.equal(f.field(tagObject, 'tag'), 'pkg-1.0.0')
        assert.equal(f.field(tagObject, 'object'), SHA)
        assert.equal(f.field(tagObject, 'type'), 'commit')
        assert.match(f.field(tagObject, 'message'), new RegExp(`\\n${PUBLISHED_TRAILER}: pkg@1\\.0\\.0$`))
        assert.match(f.field(tagObject, 'message'), /Published to npm by https:\/\/github\.com\/o\/r\/actions\/runs\/9/)
        const ref = f.calls().find(c => c.includes('repos/o/r/git/refs'))
        assert.equal(f.field(ref, 'ref'), 'refs/tags/pkg-1.0.0')
        assert.equal(f.field(ref, 'sha'), 'b'.repeat(40), 'the ref points to the tag object, not the commit')
    } finally {
        fs.rmSync(f.dir, {recursive: true, force: true})
    }
})

test('an existing annotated tag on this commit (read through its tag object): kept, nothing made', async () => {
    const f = fixture({ref: `tag ${'c'.repeat(40)}`, tagCommit: SHA})
    try {
        const {code, stdout} = await f.publish()
        assert.equal(code, 0, stdout)
        assert.match(stdout, /The tag pkg-1\.0\.0 exists on a+; skipped/)
        assert.ok(f.calls().some(c => c.includes(`repos/o/r/git/tags/${'c'.repeat(40)}`)))
        assert.ok(!f.calls().some(c => c.includes('POST')))
    } finally {
        fs.rmSync(f.dir, {recursive: true, force: true})
    }
})

test('an existing tag on another commit: not moved, the run fails at the end', async () => {
    const f = fixture({ref: `tag ${'c'.repeat(40)}`, tagCommit: 'd'.repeat(40)})
    try {
        const {code, stdout} = await f.publish()
        assert.equal(code, 1)
        assert.match(stdout, /pkg-1\.0\.0 was not created: the tag pkg-1\.0\.0 is on d+, not on a+/)
        assert.ok(!f.calls().some(c => c.includes('POST')))
    } finally {
        fs.rmSync(f.dir, {recursive: true, force: true})
    }
})

test('--github-release: the annotated tag first, then the release on it', async () => {
    const f = fixture()
    try {
        const {code, stdout} = await f.publish('--github-release')
        assert.equal(code, 0, stdout)
        const calls = f.calls()
        const tagAt = calls.findIndex(c => c.includes('repos/o/r/git/tags'))
        const releaseAt = calls.findIndex(c => c[0] === 'release' && c[1] === 'create')
        assert.ok(tagAt >= 0 && releaseAt > tagAt)
        assert.match(f.field(calls[tagAt], 'message'), new RegExp(`${PUBLISHED_TRAILER}: pkg@1\\.0\\.0`))
        assert.ok(calls[releaseAt].includes('--verify-tag'))
        assert.ok(!calls[releaseAt].includes('--target'))
    } finally {
        fs.rmSync(f.dir, {recursive: true, force: true})
    }
})

test('--only-tag: publishes nothing, tags the commit that another repository published', async () => {
    const f = fixture(), commit = 'e'.repeat(40)
    try {
        const {code, stdout} = await f.publish('--only-tag', commit)
        assert.equal(code, 0, stdout)
        assert.match(stdout, /pkg@1\.0\.0 was published by the gate/)
        assert.doesNotMatch(stdout, /Publishing pkg/)
        assert.ok(f.calls().some(c => c.includes(`object=${commit}`)))
    } finally {
        fs.rmSync(f.dir, {recursive: true, force: true})
    }
})

test('--rewrite: npm gets a new archive with the same files; another package inside, or another dist-tag, is refused', async () => {
    const f = fixture(), log = () => fs.readFileSync(path.join(f.dir, 'calls'), 'utf8').trim().split('\n').map(l => JSON.parse(l)).filter(c => c[0] === 'npm' && c[1] === 'publish')
    const pack = m => { fs.mkdirSync(path.join(f.dir, 'package'), {recursive: true}); fs.writeFileSync(path.join(f.dir, 'package/package.json'), JSON.stringify(m)); execFileSync('tar', ['--format=ustar', '-czf', path.join(f.dir, 'tarballs/pkg-1.0.0.tgz'), 'package'], {cwd: f.dir}) }
    try {
        pack({name: 'other', version: '1.0.0'}); const a = await f.publish('--rewrite'); assert.equal(a.code, 1); assert.match(a.stdout, /holds other@1\.0\.0, not pkg@1\.0\.0/)
        pack({name: 'pkg', version: '1.0.0', publishConfig: {tag: 'next'}}); const b = await f.publish('--rewrite'); assert.equal(b.code, 1); assert.match(b.stdout, /asks for the dist-tag next/)
        pack({name: 'pkg', version: '1.0.0'}); const c = await f.publish('--rewrite'); assert.equal(c.code, 0, c.stdout); assert.equal(log().length, 1); assert.match(log()[0][2], /plain-\w+\/pkg-1\.0\.0\.tgz$/)
    } finally {
        fs.rmSync(f.dir, {recursive: true, force: true})
    }
})
