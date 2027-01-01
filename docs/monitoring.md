# Security monitoring

The [Security monitoring workflow](../.github/workflows/security.yml) is scoped to
the public `woneyai/ai-enabled-budget-er` repository. It uses a standard GitHub
runner, read-only repository access and no deployment secrets. It never updates
packages, changes vendor settings or opens bank access.

## What runs

- Pull requests, pushes to `main`, manual runs and the weekly review check Python
  code for literal TLS verification overrides, selected sensitive logging
  patterns and unsafe bank rollout defaults. They check client code for
  unexpected public environment names.
- The same runs inspect the Render Blueprint, Docker exclusions, Vercel build
  configuration and Expo profiles. These rules cover selected settings committed
  to Git. Review provider console permissions and environment overrides separately.
- Each run checks the npm lockfile and pinned direct Python requirements against
  public advisory services using package metadata. The backend has no transitive
  lockfile. Indirect Python dependencies require a separate review.
- The Tuesday 14:27 UTC run and manual runs on `main` also make one unauthenticated
  GET to Woney's fixed `/healthz` endpoint. The monitor refuses redirects and
  checks response headers, database readiness, strict AI privacy and private beta
  flags. Review and approve any change to these expectations before enabling a
  provider or opening registration.

## How to verify and respond

1. Check GitHub Actions for a completed **Security monitoring** job at the
   intended commit. Verify the scheduled run history and failure notifications
   for the maintainer. A skipped or missing run gives no coverage. See
   [GitHub's schedule guidance](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows#schedule)
   for fork and inactivity restrictions.
2. Treat a failed configuration check as a reason to pause rollout. Compare the
   intended configuration with the deployed version and review recent changes.
   Repeat an unavailable service check before concluding that settings drifted.
3. Advisory findings produce a warning with counts and up to 12 package names
   per ecosystem. They also fail the scheduled job. A tool or reporting failure
   fails the job. Review findings even when a pull request check passes.
4. On a trusted checkout, review details privately with
   [npm audit](https://docs.npmjs.com/cli/v11/commands/npm-audit/) and
   [pip-audit](https://github.com/pypa/pip-audit). Record affected versions,
   exposure, owner and action. Prioritize reachable issues that affect sign-in
   or financial data. Review and test fixes before merging. Rerun the check and
   record the result. Keep source excerpts, raw reports and secrets out of
   public issues and workflow logs.

## Offline verification

From the repository root, use Python with PyYAML installed. Both commands run
locally. The tests use fixtures for HTTP and advisory responses.

```sh
python -m unittest discover -s scripts -p test_security_baseline.py
python scripts/security_baseline.py
```

These are focused checks. They provide no assurance about untested data flows,
employee devices, vendor infrastructure or administrator MFA. Verify those
controls independently before making an attestation.
