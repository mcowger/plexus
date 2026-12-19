# Vendored RevEngine action

Composite action vendored from [laude-institute/rev-engine](https://github.com/laude-institute/rev-engine) at commit `d0302b8df450ae90aaa2ade50bb7d1debeaf893c`, under the Apache-2.0 license (see `LICENSE`). Used by `.github/workflows/rev-engine-review.yml` via `uses: ./.github/actions/rev-engine`.

## Modifications relative to upstream

Listed in the header comment of `action.yml` as well (Apache-2.0 §4(b)):

- **Pinned reviewer image, no build fallback.** The `Get the reviewer` step pulls `ghcr.io/laude-institute/rev-engine-prime@sha256:277f799f80e131a3486ed097b3a7919669b01ee3ce99434abf497bc0d0afdfc6` (the image published for the vendored commit, tags `d0302b8df450…` and `content-f01fdcec7d999f509bf5cf1f1226aa86`), verifies its signed build attestation, and tags it `rev-engine:action`. Upstream's `scripts/image-tag.sh` lookup and `docker build` fallback were removed — those sources are not vendored. A pull or verification failure fails the step.
- **New input `trust-pull-request-events`** (default `"false"`). When `"true"`, `pull_request` and `pull_request_target` events skip the actor write-access check in `Check who asked`; the calling workflow is responsible for gating those events. `allow-forks` still applies; comments and manual runs are unchanged. The Plexus workflow sets it to `'true'` because its `review-gate` step does the gating.
- **Fork PR checkout under `pull_request_target`.** The PR checkout step sets `allow-unsafe-pr-checkout: true` so `actions/checkout` permits checking out fork PR commits in the trusted workflow context. Safe here because the action only reads the checkout: it is mounted read-only into the reviewer container and never built or executed, and `persist-credentials` stays `false`.
- **Action major bumps.** `actions/checkout@v4` → `v7` and `actions/upload-artifact@v4` → `v7` (Node 24); input usage is unchanged.

The files under `action/` are verbatim copies of upstream `action/*.ts` and import only each other and `node:` builtins.

## Refreshing

1. Pick a newer upstream commit and copy `action.yml` and `action/*.ts` from it verbatim.
2. Reapply the four modifications above to `action.yml`.
3. Update the pinned image digest to that commit's published image: `ghcr.io/laude-institute/rev-engine-prime:<full commit sha>` → resolve its digest (e.g. `docker buildx imagetools inspect` or the package page) and verify with `gh attestation verify oci://ghcr.io/laude-institute/rev-engine-prime@<digest> --repo laude-institute/rev-engine --signer-workflow laude-institute/rev-engine/.github/workflows/build.yml --source-ref refs/heads/main`.
4. Update this README and the `action.yml` header comment with the new commit.

Do not reformat these files; the directory is excluded in `bunfig.toml` `ignorePatterns`.
