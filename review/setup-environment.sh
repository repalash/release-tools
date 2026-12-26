#!/usr/bin/env bash
# Setup script of the cloud environment that the Claude review routine runs in: paste it in the environment's
# settings (Setup script). It writes review/RELEASE_REVIEW.md to ~/.claude/CLAUDE.md, which Claude Code loads as
# user instructions at the start of every session in that environment.
#
# REF is a commit of this repository, not a tag: Claude Code caches the result of a setup script (about two days,
# or until the script or the network hosts change), so a moved tag would not reach the routine. To update the
# instructions, put the new commit here. A failed download fails the setup, so a review never runs without them.
# Use an environment only for review routines: every session in it gets these instructions.
set -eu
REF=b306ce446583a3c18cae721ed4c5e692be7b12e4
mkdir -p ~/.claude
curl -fsSL --retry 3 "https://raw.githubusercontent.com/repalash/release-tools/$REF/review/RELEASE_REVIEW.md" -o ~/.claude/CLAUDE.md
