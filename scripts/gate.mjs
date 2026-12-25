// A workflow's calls to a release gate (https://github.com/repalash/release-gate), which reviews a release, waits for its
// owner and starts the publish. Every call carries the job's GitHub OIDC token (permissions: id-token: write); no secret
// is stored in the repository.
//
//   node gate.mjs ask     what was built waits at the gate; the run ends here
//                         npm:    RELEASE_FILE, TARBALLS_DIR, PARTIAL
//                         deploy: NAME, WORKING_DIRECTORY
//   node gate.mjs start [--in <dir>]
//                         the approved run's first call: the gate confirms it; with --in, every file of the build in
//                         <dir>/<artifact>/ is checked against the hash that was approved
//   node gate.mjs tokens  the deploy tokens, into the environment of the next steps, masked in the log
//   node gate.mjs end --ok true|false [--note <text>]
//   node gate.mjs tag --out <dir>
//                         after the gate's own repository published: downloads the published build, to tag it here
//
// Env: GATE_URL, KIND (npm | deploy), REQUEST (start, end), and the GitHub Actions defaults.
import {parseArgs} from 'node:util'
import {createHash} from 'node:crypto'
import {execFileSync} from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {pathToFileURL} from 'node:url'
import {parseRelease, readRelease, setOutputs, tarballPlan} from './lib.mjs'

const sha256 = file => createHash('sha256').update(fs.readFileSync(file)).digest('hex')
const size = bytes => bytes < 1e6 ? `${Math.max(1, Math.round(bytes / 1000))} kB` : `${(bytes / 1e6).toFixed(1)} MB`

/** The gate's address without a trailing slash: also the audience of the token, so it must match the gate's own. */
export function gateUrl (value) {
    let u
    try { u = new URL(value) } catch { /* below */ }
    if (!u || (u.protocol !== 'https:' && u.hostname !== 'localhost') || u.pathname !== '/' || u.search || u.hash) throw new Error(`gate: an address like https://gate.example.com, not "${value}"`)
    return u.origin
}

async function token (audience, env = process.env) {
    if (!env.ACTIONS_ID_TOKEN_REQUEST_URL) throw new Error('This job has no OIDC token: the calling job needs `permissions: id-token: write`.')
    const r = await fetch(`${env.ACTIONS_ID_TOKEN_REQUEST_URL}&audience=${encodeURIComponent(audience)}`, {headers: {authorization: `Bearer ${env.ACTIONS_ID_TOKEN_REQUEST_TOKEN}`}})
    if (!r.ok) throw new Error(`GitHub gave no OIDC token: HTTP ${r.status}`)
    return (await r.json()).value
}

/** One call; tries again when the gate cannot be reached or fails, never when it refuses. */
export async function call (gate, where, body, {tries = 4, delay = 3000} = {}) {
    for (let i = 1; ; i++) {
        let r, text = ''
        try {
            r = await fetch(`${gate}/api/requests${where}`, {method: 'POST', headers: {authorization: `Bearer ${await token(gate)}`, 'content-type': 'application/json'}, body: JSON.stringify(body)})
            text = await r.text()
        } catch (e) { text = e.message }
        if (r?.ok) return JSON.parse(text)
        let why = text.slice(0, 300)
        try { why = JSON.parse(text).error ?? why } catch { /* not JSON */ }
        if ((r && r.status < 500) || i >= tries) throw new Error(`The gate said no: ${why}${r ? ` (HTTP ${r.status})` : ''}`)
        console.log(`The gate did not answer (${why}); trying again`)
        await new Promise(res => setTimeout(res, delay * i))
    }
}

/** The manifest npm will find in a package: it drops the first folder of each path, whatever its name. Exactly one, or none. */
export function manifestOf (tarball) {
    const names = execFileSync('tar', ['-tzf', tarball], {encoding: 'utf8', maxBuffer: 50_000_000, stdio: ['ignore', 'pipe', 'ignore']}).split('\n').filter(Boolean)
    const odd = names.find(n => /(^|\/)\.{0,2}\/|\/\.{1,2}$|\\/.test(n.replace(/^\.\//, ''))), found = names.filter(n => /^(\.\/)?[^/]+\/package\.json$/.test(n))
    if (odd !== undefined || found.length !== 1) throw new Error(`${path.basename(tarball)}: ${odd !== undefined ? `odd path ${odd}` : `${found.length} package.json files`}`)
    return JSON.parse(execFileSync('tar', ['-xzOf', tarball, '--no-wildcards', found[0]], {encoding: 'utf8', maxBuffer: 50_000_000}))
}

/**
 * What a packed package runs when it is installed: its install scripts, and binding.gyp, which npm builds. Read from the
 * tarball, because a build step can add what the repository's package.json does not have; the gate compares the two.
 */
export function runsOnInstall (tarball) {
    const tar = (...a) => execFileSync('tar', [...a, '-f', tarball], {encoding: 'utf8', maxBuffer: 50_000_000, stdio: ['ignore', 'pipe', 'ignore']})
    const {scripts} = manifestOf(tarball), names = tar('-tz').split('\n').map(n => n.replace(/^\.\//, '')), top = n => n.split('/').length === 2
    return [...['preinstall', 'install', 'postinstall'].filter(k => scripts?.[k]), ...(names.some(n => top(n) && n.endsWith('/binding.gyp')) ? ['binding.gyp'] : [])]
}

/** What an npm release sends: its packages, notes, and the hash of each file that may be published. */
export function npmRequest (release, {releaseFile, tarballsDir, partial}) {
    let packages = release.packages, left = []
    if (partial) { const plan = tarballPlan(release.packages, tarballsDir); packages = plan.publish; left = plan.skipped }
    if (!packages.length) throw new Error('Nothing was built, so there is nothing to approve.')
    const hashes = {}
    let bytes = 0
    for (const p of packages) {
        const f = path.join(tarballsDir, p.tarball)
        if (!fs.existsSync(f)) throw new Error(`${p.tarball} was not built`)
        const inside = manifestOf(f)
        if (inside.name !== p.name || inside.version !== p.version) throw new Error(`${p.tarball} holds ${inside.name}@${inside.version}, not ${p.name}@${p.version}`)
        hashes[`npm-release-tarballs/${p.tarball}`] = sha256(f); bytes += fs.statSync(f).size
    }
    // the artifact holds these too: the publish run checks every file it finds
    for (const f of fs.readdirSync(tarballsDir)) hashes[`npm-release-tarballs/${f}`] ??= sha256(path.join(tarballsDir, f))
    hashes['npm-release-plan/release.json'] = sha256(releaseFile)
    const several = packages.length > 1
    const notes = packages.map(p => `${several ? `## ${p.name} ${p.version}\n\n` : ''}${p.changelog || p.commits.map(c => `- ${c}`).join('\n') || 'No release notes.'}`)
    if (left.length) notes.unshift(`**Left out, not built:** ${left.map(s => `${s.name} (${s.reason})`).join(', ')}`)
    return {
        kind: 'npm', environment: 'npm-publish', packages: packages.map(({name, version, dir, tarball}) => ({name, version, dir, install: runsOnInstall(path.join(tarballsDir, tarball))})),
        changelog: notes.join('\n\n').slice(0, 100_000), previous: packages[0].previousTag || '', size: `${several ? `${packages.length} packages, ` : ''}${size(bytes)} packed`, hashes,
    }
}

/** Unpacks the approved artifacts and checks them: every approved file is there, and no other. */
export async function takeBuild (answer, out) {
    for (const [name, url] of Object.entries(answer.artifacts)) {
        if (!/^[\w.-]+$/.test(name) || name.startsWith('.')) throw new Error(`odd artifact name: ${name}`)
        const dir = path.join(out, name), r = await fetch(url)
        if (!r.ok) throw new Error(`The build (${name}) could not be downloaded: HTTP ${r.status}`)
        const zip = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'gate-')), 'a.zip')
        fs.writeFileSync(zip, Buffer.from(await r.arrayBuffer()))
        fs.mkdirSync(dir, {recursive: true})
        if (fs.readdirSync(dir).length) throw new Error(`${dir} is not empty`)
        execFileSync('unzip', ['-q', '-d', dir, zip], {stdio: ['ignore', 'ignore', 'inherit']})
    }
    return checkBuild(answer.hashes, out)
}

/** The files under `out`, by artifact, must be exactly those that were approved. */
export function checkBuild (hashes, out) {
    const found = {}
    for (const f of fs.readdirSync(out, {recursive: true, withFileTypes: true})) {
        if (f.isDirectory()) continue
        const file = path.join(f.parentPath, f.name)
        if (!f.isFile()) throw new Error(`${file} is not a plain file`)
        found[path.relative(out, file).split(path.sep).join('/')] = sha256(file)
    }
    const all = new Set([...Object.keys(hashes), ...Object.keys(found)])
    for (const f of all) if (found[f] !== hashes[f]) throw new Error(`${f} is not what was approved`)
    return Object.keys(found)
}

async function main () {
    const {values: args, positionals: [what]} = parseArgs({allowPositionals: true, options: {in: {type: 'string'}, out: {type: 'string'}, ok: {type: 'string'}, note: {type: 'string', default: ''}}})
    const env = process.env, gate = gateUrl(env.GATE_URL)
    if (what === 'ask') {
        const body = env.KIND === 'deploy'
            ? {kind: 'deploy', name: env.NAME || env.GITHUB_REPOSITORY.split('/')[1], version: 'production', dir: env.WORKING_DIRECTORY || '.', hashes: {}}
            : npmRequest(parseRelease(readRelease()), {releaseFile: env.RELEASE_FILE, tarballsDir: env.TARBALLS_DIR, partial: env.PARTIAL === 'true'})
        const {id, url} = await call(gate, '', body)
        setOutputs({request: id})
        console.log(`::notice title=Waiting for approval::${url}`)
        if (env.GITHUB_STEP_SUMMARY) fs.appendFileSync(env.GITHUB_STEP_SUMMARY, `### Waiting for approval\n\n${url}\n`)
        return
    }
    if (!/^[0-9a-f]{12}$/.test(env.REQUEST ?? '')) throw new Error('request: the id that the gate sends')
    if (what === 'start') {
        const a = await call(gate, `/${env.REQUEST}/start`, {})
        const files = args.in ? checkBuild(a.hashes, args.in) : []
        setOutputs({commit: a.commit})
        console.log(`Approved: ${a.name} ${a.version} at ${a.commit}${files.length ? `; ${files.length} files match` : ''}`)
        return
    }
    if (what === 'tokens') {
        const {tokens} = await call(gate, `/${env.REQUEST}/tokens`, {})
        // the mask first, then the value; the gate takes only names like CLOUDFLARE_API_TOKEN and values of one line
        for (const [k, v] of Object.entries(tokens)) { console.log(`::add-mask::${v}`); fs.appendFileSync(env.GITHUB_ENV, `${k}=${v}\n`) }
        console.log(`Tokens: ${Object.keys(tokens).join(', ') || 'none'}`)
        return
    }
    if (what === 'tag') {
        const a = await call(gate, `/${env.REQUEST}/tag`, {})
        await takeBuild(a, args.out)
        setOutputs({commit: a.commit})
        return
    }
    if (what === 'end') { await call(gate, `/${env.REQUEST}/end`, {ok: args.ok === 'true', note: args.note}); return }
    throw new Error('usage: gate.mjs ask | start [--in <dir>] | tokens | end --ok true|false | tag --out <dir>')
}
if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) main().catch(e => { console.log(`::error::${e.message.replace(/\r?\n/g, ' ')}`); process.exit(1) })
