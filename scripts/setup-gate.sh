#!/usr/bin/env bash
# Prepares repositories for a release gate (https://github.com/repalash/release-gate). Safe to run again. For each one:
#   1. a tag ruleset: only the gate's GitHub App can make, move or delete approved/* tags
#   2. the environment takes approved/* tags and nothing else, and needs no GitHub reviewer any more
#   3. the npm trusted publisher of each package (`npm trust github`, in your terminal for the 2FA prompt)
# The ruleset comes first and the GitHub reviewer goes last, so there is no moment in which a run gets in without an
# approval, also when the script stops half-way.
#
# Needs: gh logged in with admin rights on the repositories, jq, the gate's GitHub App installed on them, and for step 3
# npm logged in. Private repositories need a paid GitHub plan for steps 1 and 2.
#
# Usage: scripts/setup-gate.sh [--skip-trust] <gate address> <spec>...
#   spec = owner/repo:workflow-file:package[,package...]      an npm release, environment npm-publish
#   spec = owner/repo:workflow-file:env=<environment>         a deploy (gate-deploy.yml)
set -euo pipefail

SKIP_TRUST=false
ARGS=()
for a in "$@"; do
    case "$a" in
        --skip-trust) SKIP_TRUST=true ;;
        -h|--help) sed -n '2,18p' "$0"; exit 0 ;;
        *) ARGS+=("$a") ;;
    esac
done
[ ${#ARGS[@]} -ge 2 ] || { sed -n '2,18p' "$0"; exit 2; }
for tool in gh jq curl; do command -v "$tool" > /dev/null || { echo "missing: $tool"; exit 1; }; done

GATE=${ARGS[0]%/}
APP=$(curl -fsS "$GATE/api/app") || { echo "$GATE has no GitHub App yet: open its page and create one first"; exit 1; }
APP_ID=$(jq -re .id <<< "$APP"); APP_SLUG=$(jq -re .slug <<< "$APP")
echo "gate: $GATE (GitHub App $APP_SLUG)"

NAME='Release gate: approved tags'
TRUST=()
FAILED=false
for spec in "${ARGS[@]:1}"; do
    IFS=: read -r repo workflow what <<< "$spec"
    [ -n "$repo" ] && [ -n "$workflow" ] && [ -n "$what" ] || { echo "bad spec: $spec"; exit 2; }
    environment=npm-publish
    [ "${what#env=}" = "$what" ] || environment=${what#env=}
    echo
    echo "== $repo ($environment)"

    # 1. the ruleset
    rules=$(jq -n --arg name "$NAME" --argjson app "$APP_ID" '{name: $name, target: "tag", enforcement: "active",
        bypass_actors: [{actor_id: $app, actor_type: "Integration", bypass_mode: "always"}],
        conditions: {ref_name: {include: ["refs/tags/approved/*"], exclude: []}},
        rules: [{type: "creation"}, {type: "update"}, {type: "deletion"}]}')
    id=$(gh api "repos/$repo/rulesets?per_page=100" | jq -r --arg name "$NAME" '[.[] | select(.name == $name and .target == "tag")][0].id // empty')
    if [ -n "$id" ]; then method=PUT path="repos/$repo/rulesets/$id"; else method=POST path="repos/$repo/rulesets"; fi
    if ! gh api -X "$method" "$path" --input - <<< "$rules" > /dev/null; then
        echo "  ERROR: the ruleset was not saved. Is the App installed on $repo ($GATE/app/#/repos)? The environment is left as it was."
        FAILED=true
        continue
    fi
    echo "  ruleset: only $APP_SLUG makes approved/* tags"

    # 2. the environment. Its reviewers stay until nothing but approved/* tags gets in, and go last.
    env_path="repos/$repo/environments/$environment"
    policies="$env_path/deployment-branch-policies"
    reviewers=$(gh api "$env_path" 2> /dev/null | jq -c '[.protection_rules[]? | select(.type == "required_reviewers") | .reviewers[]? | {type, id: .reviewer.id}]' 2> /dev/null) || true
    save_environment() {
        jq -n --argjson reviewers "$1" '{reviewers: $reviewers, deployment_branch_policy: {protected_branches: false, custom_branch_policies: true}}' \
            | gh api -X PUT "$env_path" --input - > /dev/null
    }
    save_environment "${reviewers:-[]}"
    current=$(gh api "$policies?per_page=100")
    # what else it took until now (a branch, another tag)
    for old in $(jq -r '.branch_policies[] | select((.type == "tag" and .name == "approved/*") | not) | .id' <<< "$current"); do
        gh api -X DELETE "$policies/$old" > /dev/null
    done
    if [ "$(jq '[.branch_policies[] | select(.type == "tag" and .name == "approved/*")] | length' <<< "$current")" = 0 ]; then
        gh api -X POST "$policies" -f name='approved/*' -f type=tag > /dev/null
    fi
    if [ "$(gh api "$policies?per_page=100" | jq -c '[.branch_policies[] | [.type, .name]]')" = '[["tag","approved/*"]]' ]; then
        save_environment '[]'
        echo "  $environment: takes approved/* tags only; the gate approves"
    else
        echo "  ERROR: $environment still takes something else: https://github.com/$repo/settings/environments"
        FAILED=true
    fi

    [ "${what#env=}" = "$what" ] || continue
    IFS=, read -ra pkgs <<< "$what"
    for p in "${pkgs[@]}"; do TRUST+=("npm trust github $p --file $workflow --repo $repo --env $environment --allow-publish --yes"); done
done

if [ ${#TRUST[@]} -gt 0 ]; then
    echo
    echo "== npm trusted publishers (a package set up with setup-repos.sh has this already)"
    printf '  %s\n' "${TRUST[@]}"
    if [ "$SKIP_TRUST" = false ]; then
        command -v npm > /dev/null || { echo "missing: npm"; exit 1; }
        for c in "${TRUST[@]}"; do $c || echo "     (failed: see the message above)"; sleep 2; done
    fi
fi
if [ "$FAILED" = true ]; then echo; echo "Some steps failed: see the ERROR lines above."; exit 1; fi
echo
echo "Next: connect each repository on $GATE/app/#/repos"
