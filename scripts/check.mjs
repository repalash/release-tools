// Lists the packages to publish: public packages of the `packages` input whose version is not on
// npm, in build order (a package after the listed packages it depends on). With
// --require-changelog, each of them needs a CHANGELOG.md section for its version.
//
// Usage: node check.mjs [--root <dir>] [--packages <input>] [--tag-format <format>] [--root-tag-format <format>]
//                       [--require-changelog]
// The options fall back to the env vars PACKAGES, TAG_FORMAT, ROOT_TAG_FORMAT and REQUIRE_CHANGELOG ('true').
// --root-tag-format: the tag format of the package at `.` when the others use the tag format (`v{version}`).
//
// GitHub outputs:
//   pending=true|false  there are packages to publish (also set when the changelog check fails)
//   release=<JSON>      {repository, sha, runUrl, packages: [...], errors: [...]}
// With env RELEASE_FILE, the same JSON is also written to that file (the workflow uploads it).
// Exits 1 when a changelog section is missing.
//
// A version that npm does not show yet may have been published a moment ago by the run before this one (the runs
// queue; npm can take minutes to list a version it accepted):
// - Its release tag is an annotated tag that publish.mjs made after the publish (the PUBLISHED_TRAILER line, lib.mjs):
//   published, not listed, without asking npm again.
// - Another tag (lightweight, from a release before the trailer, or made by hand): npm is asked again, past its cache,
//   up to NPM_RECHECK_TRIES times (6) every NPM_RECHECK_DELAY_MS (10000), before the version is listed. A tag made by
//   hand before the publish lists the version after those tries, with a warning.
import {parseArgs} from 'node:util'
import path from 'node:path'
import fs from 'node:fs'
import {
    clipMarkdown, commitsSince, defaultTagFormat, distTag, formatTag, isMultiPackageInput, isPrerelease, isPublished,
    previousTag, readChangelogEntry, tagExists, tagSaysPublished, readPackages, setOutputs, summaryMarkdown, tagFormatFor, tagMatchPatterns, tarballName, validateTagFormat,
} from './lib.mjs'

const {values: args} = parseArgs({
    options: {
        'root': {type: 'string', default: '.'},
        'packages': {type: 'string', default: process.env.PACKAGES || '.'},
        'tag-format': {type: 'string', default: process.env.TAG_FORMAT || ''},
        'root-tag-format': {type: 'string', default: process.env.ROOT_TAG_FORMAT || ''},
        'require-changelog': {type: 'boolean', default: process.env.REQUIRE_CHANGELOG === 'true'},
    },
})

const root = path.resolve(args.root)
const input = args.packages
const format = args['tag-format'] || defaultTagFormat(input)
validateTagFormat(format, isMultiPackageInput(input))
const rootFormat = args['root-tag-format']
if (rootFormat) validateTagFormat(rootFormat, false)

const {GITHUB_SERVER_URL, GITHUB_REPOSITORY, GITHUB_RUN_ID, GITHUB_SHA} = process.env
const release = {
    repository: GITHUB_REPOSITORY || path.basename(root),
    sha: GITHUB_SHA || '',
    runUrl: GITHUB_RUN_ID ? `${GITHUB_SERVER_URL}/${GITHUB_REPOSITORY}/actions/runs/${GITHUB_RUN_ID}` : '',
    packages: [],
    errors: [],
}

/** True when npm shows the version within the recheck tries: the run before this one published it a moment ago */
async function shownByNpm (name, version, tag) {
    const tries = Math.max(0, Number(process.env.NPM_RECHECK_TRIES ?? 6))
    const delay = Math.max(0, Number(process.env.NPM_RECHECK_DELAY_MS ?? 10000))
    for (let i = 1; i <= tries; i++) {
        console.log(`  ${name}@${version}: the tag ${tag} exists but npm does not show the version yet; asking again (${i}/${tries})`)
        await new Promise(resolve => setTimeout(resolve, delay))
        if (isPublished(name, version, {preferOnline: true})) {
            console.log(`  ${name}@${version} is on npm (published by the run before this one)`)
            return true
        }
    }
    return false
}

console.log(`Packages: ${input}; tag format: ${format}${rootFormat ? ` (root: ${rootFormat})` : ''}${args['require-changelog'] ? '; CHANGELOG entry required' : ''}`)
for (const p of readPackages(root, input)) {
    if (p.private) {
        console.log(`  ${p.name} (${p.dir}) is private; skipped`)
        continue
    }
    if (isPublished(p.name, p.version)) {
        console.log(`  ${p.name}@${p.version} is on npm`)
        continue
    }
    const own = tagFormatFor(p.dir, format, rootFormat)
    const tag = formatTag(own, p)
    if (tagSaysPublished(root, tag, p.name, p.version)) {
        console.log(`  ${p.name}@${p.version} is published: its tag ${tag} was made by the release that published it (npm does not show it yet)`)
        continue
    }
    if (tagExists(root, tag)) {
        if (await shownByNpm(p.name, p.version, tag)) continue
        console.log(`::warning::The tag ${tag} exists, but ${p.name}@${p.version} is not on npm; listed`)
    }
    const changelog = readChangelogEntry(root, p.dir, p.version)
    if (args['require-changelog'] && !changelog) {
        release.errors.push(`${p.name}@${p.version}: no section for ${p.version} in ${path.posix.join(p.dir, 'CHANGELOG.md')}`)
    }
    const prev = previousTag(root, tagMatchPatterns(own, p.name))
    release.packages.push({
        name: p.name,
        version: p.version,
        dir: p.dir,
        tag,
        distTag: distTag(p.manifest),
        prerelease: isPrerelease(p.version),
        tarball: tarballName(p.name, p.version),
        previousTag: prev,
        commits: commitsSince(root, prev, p.dir),
        changelog: changelog ? clipMarkdown(changelog, 20000, path.posix.join(p.dir, 'CHANGELOG.md')) : '',
        // the packages of this repository it builds with, and those it needs when published (a partial release leaves
        // it out when one of these is not published)
        internalDeps: p.internalDeps,
        runtimeDeps: p.runtimeDeps,
    })
    console.log(`→ ${p.name}@${p.version} is not on npm (tag ${tag}, previous ${prev || 'none'})`)
}

const pending = release.packages.length > 0
setOutputs({pending, release: JSON.stringify(release)})
if (process.env.RELEASE_FILE) {
    fs.mkdirSync(path.dirname(process.env.RELEASE_FILE), {recursive: true})
    fs.writeFileSync(process.env.RELEASE_FILE, JSON.stringify(release))
}

if (process.env.GITHUB_STEP_SUMMARY && pending) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, summaryMarkdown(release.packages))

if (release.errors.length) {
    console.error('\n' + release.errors.join('\n'))
    process.exit(1)
}
console.log(pending ? `\n${release.packages.length} package(s) to publish.` : '\nNothing to publish.')
