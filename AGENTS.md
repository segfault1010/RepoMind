# RepoMind phase handoff

For each phase, verify its acceptance criteria, run the backend and frontend tests,
database integration tests, smoke checks, browser tests and production build.
Reproduce failures, fix them and rerun the affected checks before release.
Document any unverified behavior. Review staged files for secrets and local data.
Commit each completed phase separately, tag the milestone, push the commits
and tags to https://github.com/segfault1010/RepoMind.git and verify the remote
commit IDs. Never force-push or overwrite unrelated work.
