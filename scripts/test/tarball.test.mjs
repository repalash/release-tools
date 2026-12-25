// The strict package reader: what npm pack writes is read, everything else is refused, above all archives that npm and other
// programs read differently.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'
import {execFileSync} from 'node:child_process'
import {entries, manifestOf, rewrite} from '../tarball.mjs'

const d = fs.mkdtempSync(path.join(os.tmpdir(), 'tarball-')), P = 'package/package.json', GOOD = '{"name":"good","version":"1.0.0"}', BAD = '{"name":"bad","version":"9.9.9"}'
const oct = (n, l) => `${n.toString(8).padStart(l - 1, '0')}\0`
function ent (name, body = '', type = '0', {prefix, magic = 'ustar\x0000', sum, end = '\0 '} = {}) {
    const b = Buffer.from(body), h = Buffer.alloc(512)
    for (const [t, at] of [[name, 0], [oct(0o644, 8), 100], [oct(0, 8), 108], [oct(0, 8), 116], [oct(b.length, 12), 124], [oct(0, 12), 136], ['        ', 148], [type, 156], [magic, 257], [prefix ?? '', 345]]) h.write(t, at, 'latin1')
    h.write(`${(sum ?? h.reduce((n, x) => n + x, 0)).toString(8).padStart(8 - end.length, '0')}${end}`, 148)
    return Buffer.concat([h, b, Buffer.alloc((512 - b.length % 512) % 512)])
}
const pax = (o, type = 'x') => ent('PaxHeader/x', Object.entries(o).map(([k, v]) => { const t = ` ${k}=${v}\n`, l = Buffer.byteLength(t); let n = l; while (n !== l + String(n).length) n = l + String(n).length; return n + t }).join(''), type)
const pack = (...parts) => { const f = path.join(d, 'x.tgz'); fs.writeFileSync(f, zlib.gzipSync(Buffer.concat([...parts, Buffer.alloc(1024)]))); return f }

test('what npm pack writes is read, long and accented names too', () => {
    const src = path.join(d, 'src'), long = `${'folder-with-a-long-name/'.repeat(8)}é.js`; fs.mkdirSync(path.join(src, path.dirname(long)), {recursive: true})
    fs.writeFileSync(path.join(src, long), ''); fs.writeFileSync(path.join(src, 'package.json'), '{"name":"@a/b","version":"1.2.3","publishConfig":{"access":"public","registry":"https://registry.npmjs.org/"}}')
    const f = path.join(d, JSON.parse(execFileSync('npm', ['pack', '--json', '--pack-destination', d], {cwd: src, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore']}))[0].filename.replace('@', '').replace('/', '-'))
    assert.equal(manifestOf(f).version, '1.2.3'); assert.deepEqual([...entries(f).keys()].sort(), [`package/${long}`, P].sort())
    assert.equal(manifestOf(pack(pax({path: P}), ent('x', GOOD))).name, 'good')
})

test('an archive that readers could see differently is refused', () => {
    const second = {
        'twice': [ent(P, BAD)], 'number without end': [ent('package/y', ent(P, BAD), '0', {end: ''})], 'drive': [ent('package/c:package.json', BAD)], 'junk after a name': [ent('package\0\nx/package.json', BAD)], 'header too long': [pax({uname: 'a'.repeat(70000)})], 'mark in a header': [pax({'\ufeffpath': 'package/readme'}), ent(P, BAD)], 'other case': [ent('package/PACKAGE.json', BAD)], 'another top folder': [ent('other/package.json', BAD)], 'dots': [ent('package/./package.json', BAD)], 'up': [ent('package/x/../package.json', BAD)],
        'absolute': [ent('/package.json', BAD)], 'sparse name': [pax({'GNU.sparse.name': 'package/readme'}), ent(P, BAD)], 'global header': [pax({path: 'package/readme'}, 'g'), ent(P, BAD)],
        'two headers': [pax({path: P}), pax({path: 'package/readme'}), ent('x', BAD)], 'GNU long name': [ent('././@LongLink', `${P}\0`, 'L'), ent('x', BAD)], 'GNU format': [ent('y', BAD, '0', {magic: 'ustar  \0'})],
        'old file type': [ent('package/y', BAD, '\0')], 'folder with content': [ent('package/d/', ent(P, BAD), '5')], 'link': [ent('package/y', '', '2')], 'broken header': [ent('package/y', BAD, '0', {sum: 1})], 'after the end': [Buffer.alloc(1024), ent(P, BAD)],
        'two sizes': [pax({size: 0}), ent('package/y', ent(P, BAD))], 'header for nothing': [pax({path: 'package/y'})], 'zero in a name': [pax({path: `${P}\0x`}), ent('x', BAD)],
    }
    for (const [name, parts] of Object.entries(second)) assert.throws(() => manifestOf(pack(ent(P, GOOD), ...parts)), /not a plain npm package/, name)
    assert.throws(() => manifestOf(pack(ent('--checkpoint-action=exec=id/package.json', GOOD))), /odd path/, 'a name that is an option of tar')
    assert.throws(() => manifestOf(pack(ent('package/readme', ''))), /cannot be read/)
})

test('rewrite: npm reads the same package from the new archive, and nothing else is in it', () => {
    const long = `package/${'folder/'.repeat(20)}ü.js`, f = pack(ent(P, '{"name":"good","version":"1.0.0"}'), ent('package/zh-CN.js', 'a'), ent('package/zh-cn.js', 'b'), ent('package/d', '', '5'), pax({path: long}), ent('x', 'long')), g = rewrite(f, path.join(d, 'new.tgz'))
    assert.deepEqual([...entries(g)].map(([n, [b]]) => [n, String(b)]).sort(), [...entries(f)].map(([n, [b]]) => [n, String(b)]).sort()); assert.equal([...entries(g).keys()].at(-1), P)
    fs.writeFileSync(path.join(d, 'run.sh'), 'x', {mode: 0o755})
    const src = path.join(d, 'src2'); fs.mkdirSync(src); fs.writeFileSync(path.join(src, 'package.json'), '{"name":"tool","version":"2.0.0","bin":"run.sh"}'); fs.writeFileSync(path.join(src, 'run.sh'), 'x', {mode: 0o755})
    execFileSync('npm', ['pack', '--silent', '--pack-destination', d], {cwd: src, stdio: 'ignore'}); const t = rewrite(path.join(d, 'tool-2.0.0.tgz'), path.join(d, 'tool.tgz'))
    assert.equal(entries(t).get('package/run.sh')[1], true)
    const seen = JSON.parse(execFileSync('npm', ['pack', t, '--dry-run', '--json', '--offline'], {cwd: d, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore']})), one = Array.isArray(seen) ? seen[0] : Object.values(seen)[0]
    assert.deepEqual([one.id, one.files.map(x => x.path).sort()], ['tool@2.0.0', ['package.json', 'run.sh']])
    assert.equal(Buffer.compare(fs.readFileSync(t), fs.readFileSync(rewrite(t, path.join(d, 'again.tgz')))), 0, 'the same each time')
})

test('publishConfig cannot send the publish elsewhere', () => {
    for (const c of [{'https-proxy': 'http://evil.test'}, {'strict-ssl': false}, {'@acme:registry': 'https://evil.test'}, {registry: 'https://evil.test'}, {registry: 'https://registry.npmjs.org.evil.test/'}, ['x']]) assert.throws(() => manifestOf(pack(ent(P, JSON.stringify({name: 'a', version: '1.0.0', publishConfig: c})))), /publishConfig/, JSON.stringify(c))
})
