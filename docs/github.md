# GitHub workspaces

The default local workspace accepts public repositories without signing in.
To index private source, enable the GitHub App on a trusted local machine
or a separately secured deployment. The public demo has no import, sign-in
or webhook routes. It builds Flask, Requests and Click from digest-checked
archives in a disposable database.

## Configure the app

1. Stop RepoMind and its workers. From the project root, run `make setup`
   and `make migrate` with PostgreSQL running. Migration 0008 leaves all
   existing rows in local workspace 0. Signing in never claims those rows.
2. Register a GitHub App. For a local installation use
   `http://127.0.0.1:3000` as the homepage and
   `http://127.0.0.1:3000/api/v1/auth/callback` as the callback. Leave
   device flow and setup redirects off. Request read-only **Contents**,
   **Metadata** and **Pull requests**. Install the app for selected repositories.
3. For automatic sync, subscribe to **Push**, choose JSON and configure a
   strong webhook secret. GitHub needs a reachable HTTPS URL ending in
   `/api/v1/github/webhook`. Forward only that POST path to the API on
   port 8000 for a local setup. Preserve the exact body and signature headers.
   Keep webhooks inactive if no ingress is available. Manual sync still works.
4. Fill in the following root `.env` settings. Use the same configuration
   for the API and workers. The service rejects partial credentials.

| Variable | Value |
| --- | --- |
| `GITHUB_APP_CLIENT_ID` | Client ID from the GitHub App registration |
| `GITHUB_APP_CLIENT_SECRET` | Client secret from that registration |
| `GITHUB_APP_SLUG` | The part after `github.com/apps/` |
| `GITHUB_WEBHOOK_SECRET` | Same secret as the webhook, or a fresh random secret if inactive |
| `SESSION_ENCRYPTION_KEY` | A dedicated Fernet key generated once using the command below |
| `WORKSPACE_ORIGIN` | Exact browser origin without a trailing slash, default `http://127.0.0.1:3000` |

```sh
backend/.venv/bin/python -c 'from cryptography.fernet import Fernet; print(Fernet.generate_key().decode())'
```

Keep these values out of Git. Use HTTPS outside loopback, update the callback
to match the origin, preserve the browser Origin header, and keep query
strings out of proxy access logs. Keep Redis, PostgreSQL, Ollama, metrics
and worker processes private. Protect the database, its backups and the
host disk as source-bearing storage. For a shared server use a production
Next build with a trusted reverse proxy. Do not expose the development server.

## Sign in and work

Start the services as in the [guide](guide.md) and visit the configured
origin. Select **Continue with GitHub**. Use **Manage GitHub access** to
choose installations. Paste the normal GitHub HTTPS URL with no credentials.
A GitHub App user token has the intersection of user and app access.
[GitHub documents the authorization flow and token permissions](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/generating-a-user-access-token-for-a-github-app).
The optional local `GITHUB_TOKEN` is ignored in App mode.

Each account has its own repository IDs, indexes, chats, feedback and
retention policy, even for identical GitHub URLs. The API checks the numeric
account ID before reading repository data. It checks the GitHub repository ID
and access again for reads and syncs, including Contents access for private
repositories. When access is revoked, owners can still list their saved
repository names, change retention and delete snapshots. They cannot open
the protected source. A GitHub outage may temporarily prevent reads.

- **Pull requests & retention** accepts a PR number. The summary shows the
  current title, state, branches, commits, change totals and the five most
  changed files among the first 100. It uses GitHub metadata. It does not
  send patches to a model or store them in chat.
- **Save retention** starts a new countdown from the save time. Choose
  **Keep indefinitely** to clear it. This is the default. Expired repositories
  disappear from new requests immediately. The API checks every 15 seconds
  and deletes the repository after active indexing ends. Files, chunks,
  vectors, graphs, conversations, citations and feedback cascade.
- **Remove local snapshot** immediately deletes an idle repository and its
  history. Neither deletion path changes GitHub or purges external backups.
  RQ can retain failed job IDs and errors for seven days.
- **Sign out** removes the session. Sign in again after expiry. One session
  per GitHub account is active at a time. The encrypted Redis record lasts
  at most eight hours and never longer than the token's reported lifetime.
  The browser receives an HttpOnly cookie. OAuth state and the PKCE verifier
  are single use and expire after ten minutes.

## API and synchronization

| Route | Behavior |
| --- | --- |
| `GET /api/v1/auth/session` | Mode, login and installation link |
| `GET /api/v1/auth/login` and `GET /api/v1/auth/callback` | Begin and complete GitHub authorization |
| `POST /api/v1/auth/logout` | End the session |
| `POST /api/v1/github/webhook` | Verify and coalesce default-branch pushes |
| `GET /api/v1/repos/{id}/pulls/{number}` | Read a pull request summary |
| `POST /api/v1/repos/{id}/retention` | Send `{"days":30}` for a timed deletion or `{"days":null}` to clear it. Range 1–3650 days |

In App mode, browser writes require the exact configured origin. The
webhook instead verifies the raw body using
[GitHub's signature protocol](https://docs.github.com/en/webhooks/using-webhooks/validating-webhook-deliveries).
The API stores only a one-day body digest for duplicate detection and a
pending flag per matching repository. Repeated pushes coalesce. A busy
repository, full queue or signed-out account defers dispatch. After sign-in,
the next maintenance pass can queue a sync. The worker uses the owner's
current session and refetches the default branch. A job whose session is
gone before it starts fails closed. Sign in and retry it.

## Verification scope

The database suite exercises two users of the same private repository,
including cross-account reads and writes, revoked access, duplicate deliveries,
expiry and cascade deletion. Browser checks cover both screen sizes. An
additional local run used the production Next proxy, FastAPI, Redis, an RQ
worker, BGE and PostgreSQL with two independent browser sessions. GitHub
authorization, token exchange, repository responses and webhook payloads
were simulated. No live GitHub App registration, external webhook delivery
or third-party private repository was used. The static demo build checks
the pinned manifest and generated assets independently.
