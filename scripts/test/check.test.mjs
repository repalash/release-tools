import {test} from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {execFile, execFileSync} from 'node:child_process'
import {promisify} from 'node:util'
import {publishedTagMessage} from '../lib.mjs'

const script = path.join(import.meta.dirname, '..', 'check.mjs')
const run = promisify(execFile)

test('writes the release JSON to RELEASE_FILE (a private package: no npm lookup)', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'release-check-'))
    try {
        fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({name: 'x', version: '1.0.0', private: true}))
        const file = path.join(root, 'out', 'release.json')
        await run(process.execPath, [script, '--root', root], {env: {PATH: process.env.PATH, GITHUB_REPOSITORY: 'owner/repo', RELEASE_FILE: file}})
        assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), {repository: 'owner/repo', sha: '', runUrl: '', packages: [], errors: []})
    } finally {
        fs.rmSync(root, {recursive: true, force: true})
    }
})

// A repository with one public package, committed (and tagged with `tag`, if given), and an `npm` on PATH that says
// E404 until its `okAt`-th call (0: never), and logs each call's arguments
// (`message`: the tag is annotated, with that message)
function fixture ({tag, okAt, message}) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'release-check-'))
    fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({name: 'pkg', version: '1.0.0'}))
    const git = (...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], {cwd: root, stdio: 'ignore'})
    git('init', '-q')
    git('add', '.')
    git('commit', '-q', '-m', 'release')
    if (tag) git('tag', ...(message ? ['-a', '-m', message] : []), tag)
    const bin = path.join(root, '.bin')
    fs.mkdirSync(bin)
    fs.writeFileSync(path.join(bin, 'npm'), `#!/bin/sh
n=$(cat "${bin}/count" 2>/dev/null || echo 0); n=$((n + 1)); echo $n > "${bin}/count"
echo "$*" >> "${bin}/calls"
if [ ${okAt} -gt 0 ] && [ $n -ge ${okAt} ]; then echo '"1.0.0"'; exit 0; fi
echo '{"error":{"code":"E404","summary":"404 Not Found"}}'; exit 1
`, {mode: 0o755})
    const calls = () => fs.readFileSync(path.join(bin, 'calls'), 'utf8').trim().split('\n')
    const check = async () => {
        const file = path.join(root, 'out', 'release.json')
        const {stdout} = await run(process.execPath, [script, '--root', root], {
            env: {PATH: `${bin}:${process.env.PATH}`, RELEASE_FILE: file, NPM_RECHECK_TRIES: '3', NPM_RECHECK_DELAY_MS: '0'},
        })
        return {stdout, packages: JSON.parse(fs.readFileSync(file, 'utf8')).packages.map(p => p.name)}
    }
    return {root, calls, check}
}

test('a version npm does not show yet, whose tag exists (the run before published it a moment ago): asked again, not listed', async () => {
    const f = fixture({tag: 'publish@1.0.0', okAt: 2})
    try {
        const {packages, stdout} = await f.check()
        assert.deepEqual(packages, [])
        assert.match(stdout, /pkg@1\.0\.0 is on npm \(published by the run before this one\)/)
        assert.deepEqual(f.calls(), ['view pkg@1.0.0 version --json', 'view pkg@1.0.0 version --json --prefer-online'])
    } finally {
        fs.rmSync(f.root, {recursive: true, force: true})
    }
})

test('a tag without the version on npm (made by hand before the publish): listed after the tries, with a warning', async () => {
    const f = fixture({tag: 'publish@1.0.0', okAt: 0})
    try {
        const {packages, stdout} = await f.check()
        assert.deepEqual(packages, ['pkg'])
        assert.match(stdout, /::warning::The tag publish@1\.0\.0 exists, but pkg@1\.0\.0 is not on npm; listed/)
        assert.equal(f.calls().length, 4)
    } finally {
        fs.rmSync(f.root, {recursive: true, force: true})
    }
})

test('a new version with no tag: listed after one npm lookup, no waiting', async () => {
    const f = fixture({okAt: 0})
    try {
        const {packages} = await f.check()
        assert.deepEqual(packages, ['pkg'])
        assert.deepEqual(f.calls(), ['view pkg@1.0.0 version --json'])
    } finally {
        fs.rmSync(f.root, {recursive: true, force: true})
    }
})

test('a version whose tag publish.mjs made (annotated, with the published trailer): not listed, npm not asked again', async () => {
    const f = fixture({tag: 'publish@1.0.0', okAt: 0, message: publishedTagMessage('pkg', '1.0.0', 'https://github.com/o/r/actions/runs/1')})
    try {
        const {packages, stdout} = await f.check()
        assert.deepEqual(packages, [])
        assert.match(stdout, /pkg@1\.0\.0 is published: its tag publish@1\.0\.0 was made by the release that published it/)
        assert.deepEqual(f.calls(), ['view pkg@1.0.0 version --json'])
    } finally {
        fs.rmSync(f.root, {recursive: true, force: true})
    }
})

test('an annotated tag made by hand, or the trailer of another version: npm asked again, then listed', async () => {
    for (const message of ['v1.0.0 by hand', publishedTagMessage('pkg', '0.9.0'), publishedTagMessage('other', '1.0.0')]) {
        const f = fixture({tag: 'publish@1.0.0', okAt: 0, message})
        try {
            const {packages, stdout} = await f.check()
            assert.deepEqual(packages, ['pkg'])
            assert.match(stdout, /::warning::The tag publish@1\.0\.0 exists, but pkg@1\.0\.0 is not on npm; listed/)
            assert.equal(f.calls().length, 4)
        } finally {
            fs.rmSync(f.root, {recursive: true, force: true})
        }
    }
})
