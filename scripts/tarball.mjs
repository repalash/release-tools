// Reads a packed npm package the way npm does, or refuses it. Whoever builds a package decides every byte of the archive, and
// two readers can see different files in a crafted one: the approval would name one package and npm would publish another.
// So this takes only the plain form that `npm pack` writes: files and folders under package/, long names in a pax header,
// nothing else. No archive program is started. The same file is in release-tools and in release-gate.
import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'

const MAX = 1_000_000_000
/** Settings a package may carry for its own publish. npm takes any of its settings from here, a proxy or a registry too. */
const PUBLISH_CONFIG = new Set(['access', 'tag', 'registry', 'provenance', 'directory', 'linkDirectory', 'executableFiles', 'main', 'module', 'browser', 'types', 'typings', 'typesVersions', 'exports', 'bin', 'type', 'sideEffects', 'unpkg', 'jsdelivr', 'umd:main', 'os', 'cpu', 'libc'])

/** The files in the archive, by path, with a leading package/. */
export function entries (tarball) {
    const no = why => { throw new Error(`${path.basename(tarball)} is not a plain npm package: ${why}`) }
    const zip = fs.readFileSync(tarball)
    if (zip[0] !== 0x1f || zip[1] !== 0x8b) no('not gzip')
    let b
    try { b = zlib.gunzipSync(zip, {maxOutputLength: MAX}) } catch (e) { no(e.message) }
    const utf8 = new TextDecoder('utf-8', {fatal: true}), files = new Map(), seen = new Set()
    const text = (from, len) => { const s = b.subarray(from, from + len), end = s.indexOf(0); try { return utf8.decode(end < 0 ? s : s.subarray(0, end)) } catch { return no('a name that is not UTF-8') } }
    const octal = (from, len) => { const s = b.toString('latin1', from, from + len); return /^ *[0-7]+[ \0]*$/.test(s) ? parseInt(s, 8) : no('an odd number in a header') }
    let i = 0, long = null
    for (;;) {
        if (i + 512 > b.length) no('cut off')
        const h = b.subarray(i, i + 512)
        if (h.every(x => x === 0)) { if (long !== null || b.subarray(i).some(x => x !== 0)) no('something after its end'); break }
        const sum = h.reduce((n, x, k) => n + (k >= 148 && k < 156 ? 32 : x), 0)
        if (octal(i + 148, 8) !== sum) no('a broken header')
        if (h.toString('latin1', 257, 265) !== 'ustar\x0000') no('another tar format')
        const type = String.fromCharCode(h[156]), size = octal(i + 124, 12), at = i + 512
        if (size > MAX || at + size > b.length) no('cut off')
        i = at + Math.ceil(size / 512) * 512
        if (type === 'x') {
            if (long !== null) no('two long names in a row')
            long = pax(b.subarray(at, at + size), no)
            continue
        }
        if (type !== '0' && type !== '5') no(`an entry of type ${JSON.stringify(type)}`)
        if (type === '5' && size) no('a folder with content')
        // npm writes the size a second time next to a long name: it must be the same one
        if (long?.size !== undefined && long.size !== String(size)) no('two sizes for one file')
        const prefix = text(at - 512 + 345, 155), own = text(at - 512, 100)
        let name = long?.path ?? (prefix ? `${prefix}/${own}` : own)
        long = null
        if (type === '5') name = name.replace(/\/$/, '')
        const parts = name.split('/')
        // eslint-disable-next-line no-control-regex
        if (parts[0] !== 'package' || parts.some(p => p === '' || p === '.' || p === '..') || /[\\\x00-\x1f\x7f]/.test(name)) no(`an odd path ${JSON.stringify(name)}`)
        if (type === '5') continue
        // also as a disk that ignores upper and lower case, or how an accent is written, would see it
        const key = name.normalize('NFKC').toLowerCase()
        if (seen.has(key)) no(`${name} is there twice`)
        seen.add(key); files.set(name, b.subarray(at, at + size))
    }
    return files
}
/** What a pax header says about the next file: its long name, its size; times and owners do not matter. */
function pax (b, no) {
    let i = 0
    const out = {}, keys = new Set()
    while (i < b.length) {
        const space = b.indexOf(32, i), len = Number(b.toString('latin1', i, space)), end = i + len
        if (space < 0 || !/^[1-9]\d*$/.test(b.toString('latin1', i, space)) || end > b.length || end <= space || b[end - 1] !== 10) no('a broken long name')
        let line
        try { line = new TextDecoder('utf-8', {fatal: true}).decode(b.subarray(space + 1, end - 1)) } catch { no('a name that is not UTF-8') }
        const eq = line.indexOf('='), key = line.slice(0, eq), value = line.slice(eq + 1)
        if (eq < 1 || keys.has(key) || /[\n\0]/.test(line) || !['path', 'size', 'mtime', 'atime', 'ctime', 'uid', 'gid', 'uname', 'gname'].includes(key)) no(`an odd header ${JSON.stringify(key)}`)
        keys.add(key)
        if (key === 'path') out.path = value || no('an empty name')
        if (key === 'size') out.size = value
        i = end
    }
    return out
}

/** The package.json that npm will publish. */
export function manifestOf (tarball) {
    const file = entries(tarball).get('package/package.json'), no = why => { throw new Error(`${path.basename(tarball)}: ${why}`) }
    let m
    try { m = JSON.parse(new TextDecoder('utf-8', {fatal: true, ignoreBOM: true}).decode(file)) } catch { no('its package.json cannot be read') }
    if (!m || typeof m !== 'object' || Array.isArray(m) || typeof m.name !== 'string' || typeof m.version !== 'string') no('its package.json has no name or version')
    const c = m.publishConfig ?? {}, odd = typeof c !== 'object' || Array.isArray(c) ? 'publishConfig' : Object.keys(c).find(k => !PUBLISH_CONFIG.has(k))
    if (odd !== undefined) no(`publishConfig sets ${JSON.stringify(odd)}, which could send the publish elsewhere`)
    if (c.registry !== undefined && !/^https:\/\/registry\.npmjs\.org\/?$/.test(c.registry)) no('publishConfig names another registry')
    return m
}
