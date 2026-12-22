#!/usr/bin/env bash
# SPDX-License-Identifier: MIT
# © 2026 Hannes Stauss (scalarion@nimblescape.com)
# Licensed under the MIT License. See LICENSE in the repository root for details.

# Deletes the workflow runs of the pull request of the branch $1 that wait for an approval. The jobs "pull request" of
# the pin workflows (docker-cli.yml, buildx-image.yml, vm-image.yml, lima.yml, node-version.yml) open their pull request
# with the GITHUB_TOKEN, and GitHub creates the runs of the event pull_request of such a pull request only in the state
# "approval required" (conclusion action_required): they run no job until a person approves them. The job starts the
# workflow "CI" (lima.yml also "VM image") on the branch itself instead, and the checks of that run appear on the pull
# request. A waiting run that nobody approves ends as a failed run when the pull request is merged or closed, so every
# pin left one failed run of each workflow that its change starts in the list of runs (for example the run 42367557515
# of "CI" for the pull request #81). The job "commit" of readme-gif.yml pushes the GIF of the README with the
# GITHUB_TOKEN to a branch that can have a pull request, which creates such runs too. A deleted run is gone from that list.
#
#   bash scripts/drop-approval-runs.sh lima-2.3.0
#
# GitHub creates these runs a few seconds after the pull request, but one of them can show in the list of runs much
# later: the run of docker-cli.yml for the pull request #174 was not in the list within 30 seconds after the pull
# request, while the run of "CI" was. So the script looks for them every 5 seconds for the whole 2 minutes. Each day,
# the job "Leftover approval runs" of daily-checks.yml runs it with --leftovers instead: it deletes once every run of
# the event pull_request that github-actions[bot] started (no person can have started it) and that still waits for an
# approval, or that ended as failed without a job (GitHub ends a waiting run so at the merge or close of its pull
# request). With DRY_RUN=1 (the run of daily-checks.yml for a pull request) it only lists them.
#
#   bash scripts/drop-approval-runs.sh --leftovers
#
# The script never fails: a run that it cannot list or delete gives a warning, because the pull request and its checks
# are there already. It needs GH_TOKEN with the permission actions: write and GITHUB_REPOSITORY, as GitHub Actions sets
# them, and the GitHub CLI.
set -u

target="${1:?the branch of the pull request, or --leftovers}"
poll_seconds=5
max_polls=24
dry_run="${DRY_RUN:-0}"
verb=Deleted
[[ "$dry_run" == 1 ]] && verb='Would delete'

deleted=0
failed=' '

# Deletes the run $1 (or only names it with DRY_RUN=1); $2 says what it is.
delete_run() {
  local id="$1" what="$2"
  [[ "$failed" == *" $id "* ]] && return
  if [[ "$dry_run" == 1 ]]; then
    echo "Would delete the run $id $what."
    deleted=$((deleted + 1))
  elif gh api --method DELETE "repos/$GITHUB_REPOSITORY/actions/runs/$id" > /dev/null; then
    echo "Deleted the run $id $what."
    deleted=$((deleted + 1))
  else
    echo "::warning::Could not delete the run $id $what."
    failed="$failed$id "
  fi
}

if [[ "$target" == --leftovers ]]; then
  bot='.workflow_runs[] | select(.triggering_actor.login == "github-actions[bot]" and .run_attempt == 1) | .id'
  if ids="$(gh api "repos/$GITHUB_REPOSITORY/actions/runs?event=pull_request&status=action_required&per_page=100" --jq "$bot")"; then
    for id in $ids; do delete_run "$id" 'of a pull request of github-actions[bot], which waits for an approval'; done
  else
    echo "::warning::The runs that wait for an approval could not be listed."
  fi
  if ids="$(gh api "repos/$GITHUB_REPOSITORY/actions/runs?event=pull_request&status=failure&per_page=100" --jq "$bot")"; then
    for id in $ids; do
      # Only a run without a job: one that waited for an approval until its pull request was merged or closed.
      if ! jobs="$(gh api "repos/$GITHUB_REPOSITORY/actions/runs/$id/jobs?per_page=1" --jq '.total_count')"; then
        echo "::warning::The jobs of the run $id could not be listed."
        continue
      fi
      [[ "$jobs" == 0 ]] && delete_run "$id" 'of a pull request of github-actions[bot], which ended without a job'
    done
  else
    echo "::warning::The failed runs of pull requests could not be listed."
  fi
  echo "$verb $deleted leftover runs of pull requests of github-actions[bot]." | tee -a "${GITHUB_STEP_SUMMARY:-/dev/null}"
  exit 0
fi

branch="$target"
for ((poll = 1; poll <= max_polls; poll++)); do
  sleep "$poll_seconds"
  if ! ids="$(gh api "repos/$GITHUB_REPOSITORY/actions/runs?branch=$branch&event=pull_request&status=action_required&per_page=100" --jq '.workflow_runs[].id')"; then
    echo "::warning::The runs of the branch $branch could not be listed."
    continue
  fi
  for id in $ids; do delete_run "$id" "of the pull request of $branch, which waited for an approval"; done
done
echo "$verb $deleted runs of the pull request of $branch that waited for an approval." | tee -a "${GITHUB_STEP_SUMMARY:-/dev/null}"
exit 0
