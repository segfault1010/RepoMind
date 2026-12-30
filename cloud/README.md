# RepoMind cloud workspace

The [cloud workspace](https://getrepomind.pages.dev/)
uses the same Next.js workspace as the Linux deployment. Pages serves the export and uses a private service binding to call a Worker for API requests. D1 stores GitHub identities, encrypted
short-lived tokens, snapshots, chunks, embeddings and conversations.
Cloudflare Queues runs indexing jobs. Workers AI processes source text for
embeddings and reranking and generates answers from retrieved excerpts.
Only import repositories whose owners permit this processing.

## Guest demo

The [live demo](https://getrepomind.pages.dev/demo) uses three pinned public
Python snapshots. The cloud build reuses the public export or runs
`make public-export` if absent. Set up PostgreSQL and the encoder as in
the local installation before the first export. Regenerate the export
and update `frontend/src/app/demo/examples.json` together when changing pins.
The build checks the repository, commit and chunk count and includes each license.

Guest search and chat accept same-origin JSON requests to the allowlisted
`/api/demo/{slug}/search` and `/api/demo/{slug}/chat/stream` routes under the
existing IP limits. They share Workers AI capacity with the workspace. Source,
graphs, summaries and keyword search require no AI. Guest handlers receive
no database binding or GitHub credentials. The browser keeps the current
conversation in memory until reset, reload or a change of repository.

With Playwright browsers installed, run
`node frontend/scripts/check-guest.mjs https://getrepomind.pages.dev`
to test the signed-out production path in Chromium, Firefox and WebKit.
This uses live AI for two searches and one cited answer.

## Registration and deployment

Use the project Node version, installed frontend dependencies and Wrangler
authenticated to the intended free account. For a separate installation,
create a D1 database and queue, then change the Worker name, origin, database
ID and queue bindings in `cloud/wrangler.jsonc`. Do not share the production
database across environments. The schema uses additive CREATE IF NOT EXISTS
statements. Run these commands from the checkout.

```sh
make cloud-test cloud-build
(cd frontend && npx --no-install wrangler d1 execute repomind-workspace --remote --config ../cloud/wrangler.jsonc --file ../cloud/schema.sql)
make deploy
```

The workspace refuses anonymous access while registration is pending. Run
`python3 deploy/register.py getrepomind.pages.dev` on the
administrator's computer. Review the GitHub App manifest in the browser.
The helper writes a protected, ignored `deploy/.env` and refuses to replace
an existing configuration. Run `python3 cloud/secrets.py` to install only the
five App and session secrets in the Worker. Keep the same session key across
deployments. A new key requires invalidating old sessions.

Check `/api/v1/auth/session` for configured sign-in. Sign in, open
**Manage GitHub access**, install for selected repositories and paste a
canonical GitHub URL. Validate a fresh import, source navigation, a cited
answer and a second user's access denial. Test push sync on a branch that
matches the repository default. A verified default-branch push immediately
queues indexing for eligible owners, including signed-out owners when
installation authentication is configured. If an import
is running, changes are combined into a follow-up job when it finishes.
Duplicate deliveries do not start extra jobs. The 15-minute maintenance
task recovers pending work after sign-in or a queue outage. Free quotas
still apply, and indexing time depends on the changes and queue depth.

## Background sync after logout

Generate a private key in the existing GitHub App settings. Keep the PEM
outside the checkout with owner-only permissions (chmod 600). With
deploy/.env configured and Wrangler signed in to the deployment account,
run `backend/.venv/bin/python cloud/install_key.py /path/to/app.pem` from the project root.
The script verifies the App identity and uploads GITHUB_APP_PKCS8 as a
Worker secret. Secure the original key and revoke unused keys in GitHub.

When the owner has no active session, the queue worker requests a temporary
read-only contents token for the single installed repository. It checks the
repository identity and the importing user's access before indexing. Browser
requests still require a valid user session. Removing the snapshot stops
sync for that workspace. Removing GitHub App access stops new deliveries.
Without the Worker secret, pending pushes wait for an active session.

## Usage indicator

The **Free tier** button opens a breakdown of available AI neurons,
Worker requests, queue operations and database row reads and writes.
The signed-in API exposes aggregate balances, a measurement time and the
next midnight UTC reset. Estimates include other activity on the same
Cloudflare account. Analytics can lag behind enforcement. RepoMind rounds
consumption up and never shows a negative balance. The per-user repository
count and the size of this D1 database are read separately. These capacities
do not reset each day.

For a new deployment, apply the schema first. Set the Worker secrets
`CF_ANALYTICS_ACCOUNT` to the Cloudflare account ID and
`CF_ANALYTICS_TOKEN` to a dedicated [Account Analytics Read token](https://developers.cloudflare.com/analytics/graphql-api/getting-started/authentication/api-token-auth/)
scoped to that account. Keep deployment credentials out of the Worker.
The existing 15-minute task requests only sums from Cloudflare GraphQL.
D1 keeps a single reading. Refresh reads that saved sample and current
capacity without calling the provider from the browser. The UI flags
readings older than 30 minutes and discards daily totals at UTC rollover.
Absent analytics are shown as unavailable. A failed refresh does not
interrupt sync or change limits.

## Quota recovery

Keep GitHub App access enabled for each imported repository that needs
signed-out sync. A paused run keeps its place, completed files and the
previous published snapshot. The workspace shows the reason and earliest
retry time in local time. A push during a pause marks the repository for
another check after the run finishes. Removing the snapshot or reaching its
retention date cancels the work.

- Daily [Workers AI](https://developers.cloudflare.com/workers-ai/platform/pricing/)
  and [D1 read/write](https://developers.cloudflare.com/d1/platform/pricing/)
  allowances reset at 00:00 UTC. If only AI is exhausted, use Keyword
  search on indexed files. Re-submit questions and searches yourself.
- GitHub throttling follows [GitHub's retry and reset headers](https://docs.github.com/en/rest/using-the-rest-api/rate-limits-for-the-rest-api).
  Temporary capacity issues and queue errors are checked again by the scheduler.
- Every 15 minutes, the scheduler claims up to five eligible paused or
  interrupted runs. The reset time is the earliest retry time. Queue
  backlog and continued limits can delay completion. If D1 cannot record a
  pause, unfinished runs become eligible after 30 minutes without progress.
- A [Workers request cap](https://developers.cloudflare.com/workers/platform/limits/)
  can block the app before custom messages or webhook handlers run. To
  catch missed pushes, the scheduler also compares default-branch heads
  for ready installed repositories after the daily reset, three per tick.
- Storage capacity, repository count, file size, revoked permissions and
  expired retention require user or operator action. An import rejected
  before it was saved must be submitted again. No paid fallback is enabled.

Apply the additive schema before deploying the Worker. The December 27
release verified paused imports, subsequent pushes while signed out,
manual sync, queue outages, GitHub throttling, partial progress and recovery
using simulated limits. Chromium, Firefox and WebKit loaded the deployed
frontend with isolated test responses for pause and resume. Production
scheduler metadata and an authenticated workspace were checked separately.
Real production quota exhaustion was intentionally left untested.

## Free tier and differences

- The free deployment supports five repositories per user. Imports accept
  up to 1,000 supported files, 500 KB per file and 25 MB of source in total.
  Large trees, large files and expensive requests can hit Cloudflare CPU,
  AI, D1 or queue limits sooner. Keyword search remains available on indexed
  sources if AI quota is exhausted. No paid fallback is configured.
- This backend uses line and declaration boundaries, heuristic local import
  resolution, quantized BGE vectors and a 4,000-chunk semantic search window
  per filter. Narrow larger searches by file or language. Linux runs the
  Tree-sitter, ONNX and pgvector pipeline. Results and timings can differ.
- Saved snapshots remain until removal or retention expiry. Expiry blocks
  reads immediately and scheduled cleanup cascades to history and chunks.
  Provider backup retention applies separately. Users can remove a snapshot
  after losing GitHub access. Access to source and conversations requires a
  current authorization check. One session per account lasts up to eight hours.
- Review [Workers limits](https://developers.cloudflare.com/workers/platform/limits/),
  [D1 quotas](https://developers.cloudflare.com/d1/platform/pricing/),
  [Queues quotas](https://developers.cloudflare.com/queues/platform/pricing/)
  and [AI allocation](https://developers.cloudflare.com/workers-ai/platform/pricing/)
  before inviting users. Keep the account on Free.

## Production verification on 24 December 2026

The deployed workspace completed real GitHub App sign-in, indexed six files
and 25 chunks from the public `pypa/sampleproject` commit `621e497`, and
returned the correct function first in all five search modes. A generated
answer cited the implementation and test. Opening the first citation showed
the correct source lines. Sync reused all 25 vectors. Reload, test snapshot
removal and logout were exercised. Anonymous repository requests returned
HTTP 401.

Private repository access, cross-account isolation and signed webhooks were
initially tested with simulated identities or events. See the live checks
below for private imports and pushes. Quota exhaustion remains untested.

## Public address

Only https://getrepomind.pages.dev/ serves the application. Configure GitHub
with the exact callback path `/api/v1/auth/callback` and webhook path
`/api/v1/github/webhook` on this origin. Pages rejects preview hosts and uses
the WORKSPACE service binding for API requests. The original Worker accepts signed GitHub webhooks for compatibility.
Direct browser requests redirect to Pages and other writes are rejected. The retired sample site redirects to the workspace.
Use `REPOMIND_STRESS=1 make cloud-test` for the isolated concurrency test.

## Single-domain regression results

The production sign-in screen passed reload, keyboard focus, horizontal
overflow and JavaScript error checks in Chromium, Firefox and WebKit at
360, 768 and 1440 CSS pixels. The link became usable in 282–1060 ms in
these nine runs. A signed-in browser imported PyPA sampleproject, ranked
`add_one` first in all five modes (765–1094 ms), opened the correct citation,
reused all 25 vectors on sync, removed the sample and signed out.

All 60 production reads of the landing page and anonymous session endpoint
succeeded. At six concurrent requests the observed p95 was 63 ms. These
measurements depend on network and cache conditions. The separate stress
test used in-memory SQLite with simulated providers and checked 4,200 mixed
requests through 64 concurrent clients. It does not measure Cloudflare
capacity or AI saturation. The local worker benchmark reconciled an
interrupted job in 82.61 seconds and verified cleanup and retry.

These checks used desktop browser engines and simulated screen sizes.
Physical devices, real private imports, live GitHub pushes, quota exhaustion
and sustained production indexing load were outside this run.

## Live private push verification

A later production check installed the GitHub App with read-only access
to one temporary private repository containing synthetic Python code.
After the initial import, a push to main changed one function. The webhook
set the pending flag within eight seconds. The next scheduled run published
the exact pushed commit in about 15 minutes. No one clicked Sync or invoked
the sync API. The frontend was updated and reloaded while the event was
still pending, and the tab showed the old commit before the scheduled run.
It recovered from a transient status timeout automatically, displayed the
new source and returned the new function in semantic search. The test
snapshot, private GitHub repository and temporary installation were removed.

## Immediate dispatch

The cloud workspace checks status every ten seconds while visible and
on return to the tab. This read does not trigger synchronization. Immediate
dispatch requires the GitHub App to be installed for the repository, even
for a public project. No paid services or fallback plans are configured.

A subsequent private test pushed a one-file Python change between scheduler
runs. GitHub completed the push at 14:31:34 UTC. The queue entry was created
at 14:31:35 and a read at 14:31:58 confirmed the exact new commit was active
and ready. The open tab displayed the changed function and semantic search
returned it without a reload or manual sync. These are observations from a
small fixture. Large imports, service limits and bursts can take longer.

## Signed-out push verification

On December 27, 2026, a temporary personal private repository was imported
at commit `68b2690`. After logout, the test browser had no workspace tabs
open and D1 showed zero sessions for the owner. The first push exposed a
GitHub installation response with `permissions.pull=false` despite a successful
commits read. The worker now verifies installation access by reading commits
and retains the separate pull permission check for user tokens.

After the fix, a fresh push finished at 10:01:04 UTC. The job was queued
by 10:01:06. At 10:01:27 the active snapshot was ready at the exact pushed
commit `23e3413`, still with zero sessions. Anonymous access returned 401.
After sign-in, semantic search found the new function and source without
manual sync. The test snapshot and repository were removed. Organization
collaborator checks were tested with simulated GitHub responses only.

## Live workspace checks on December 27, 2026

The signed-in run used [RepoMind](https://getrepomind.pages.dev/) with
PagePilot for read-only navigation and a disposable PyPA sampleproject
snapshot for changes. The following observations apply to these repositories
and this run.

| Area | Live checks |
| --- | --- |
| Account and navigation | GitHub sign-in, Manage GitHub access, repository picker, dashboard, workspace, reload |
| Import and sync | Public import, invalid URL, manual sync with all 25 vectors reused, cancellation of removal |
| Source | Summary links, file selection, collapse and expand, chunk selection, plain text and read-only editor |
| Graph | Find file, cycle filter with no matches, all three directions, zoom, fit, pagination, follow a dependent, open source, close and Escape |
| Search | All five modes ranked `add_one` first. Language and file filters narrowed keyword search to one result. Opening it selected the matching file. |
| Chat | Both suggestions, three retrieval modes, Enter and Send, stop and retry, citations in the editor and on GitHub, both ratings, history and new conversations |
| Repository tools | PR 248 showed the expected README change. Scheduling deletion for seven days persisted across reload. Clearing it restored indefinite retention. |
| Responsive layout | Files, Source and Ask AI panels, narrow graph and viewport checks at 320, 375 and 768 CSS pixels |

Two UI problems surfaced. The retention selector defaulted to 30 days
even with an existing schedule. Invalid URL warnings remained visible
outside the import form. Browser regression tests cover both fixes.

After deployment, the live selector showed the saved date after reload
and disabled saving an unchanged selection. The import warning stayed
inside the form and cleared on edit. A missing PR returned an access
message, and retrying with PR 248 succeeded. Open workspace, nested folders,
the commit link, an empty keyword result, sample removal and sign-out
followed by reload all worked. PagePilot remained ready at the same commit.
The signed-out page passed load, reload, keyboard focus, overflow and
JavaScript error checks in Chromium, Firefox and WebKit at 360, 768 and
1440 CSS pixels.

The automated run passed 162 backend tests with database integration
and 95% coverage, two frontend unit tests, nine cloud tests including
concurrency, and 34 desktop and mobile browser tests. Smoke checks,
cross-account isolation and production builds passed. Failure recovery
for provider outages, interrupted streams and stale snapshots was tested
with simulated responses. The live session used one account. Physical
devices, other users' installations, real quota exhaustion and waiting
for scheduled deletion were outside this run.

## Vercel frontend

[RepoMind on Vercel](https://getrepomind.vercel.app/) builds from the
`frontend` directory. Its `vercel.json` selects the static cloud export
and sets `NEXT_PUBLIC_GUEST_SITE=1` for this build only. The landing page
renders without a session request. Guest search and chat use the sample
routes on Cloudflare via Vercel rewrites. GitHub sign-in and authenticated
workspaces stay on the registered Cloudflare origin. No GitHub App credentials
or database bindings belong in the Vercel project.

Deploy Cloudflare before Vercel when changing sample data or API handling.
The Worker accepts the exact production Vercel origin only for guest POSTs
on the three pinned repositories. Preview domains cannot submit queries.
Run the guest browser script above against both production domains and
check the first search opens the already loaded source without a second
file download. The script does not grant GitHub permissions or verify
a private import.

## Chat and graph regression checks

A standalone greeting such as `hi`, `Hello!` or `hey there` should return a
short welcome with no citations, including after a code question. A question
such as `Hi, where is login defined?` still searches the repository. The
workspace and guest demo use the last question only for likely follow-ups.
This heuristic can miss ambiguous references. Verify technical claims against
the linked source.

The circular filter counts files in all multi-file cycles, including when
an unrelated README is selected. Check both directions of an import and
confirm indirect dependents appear only once under potential impact. Cloud
graphs use static import patterns. Computed paths and project-specific aliases
can be missing. Newly recognized dynamic imports with literal paths appear
when the importing file is indexed again. An unchanged sync reuses its saved
import list.

During live verification, GitHub sign-in and an existing public snapshot sync
succeeded. A new private fixture was denied before installation access was
granted. After selecting that fixture in the GitHub App, the first production
import indexed five files. A subsequent sync reused all seven vectors.
The browser showed the expected two-file cycle, isolated README, TypeScript
import and reverse impact. Graph navigation and a chat citation opened the
expected source. A graph-assisted follow-up identified the caller. The
greeting and conversation history survived a reload. This check used
synthetic data.

The cloud chat now checks each sentence before displaying it. If no cited
claim survives, it returns an insufficient-evidence message without links.
Reopening older chats filters recognized abstentions without rewriting stored
messages. The invoice-table question that previously showed six unrelated
links returned none on retest, including after reopening the original chat.

Test topic changes by asking for a real function's return value, then asking
which file implements a nonexistent OAuth callback and where it redirects.
The model should decline the second question. Also check a genuine follow-up
such as `Where is it called?` immediately after the function question.
These checks use English phrasing and source numbers. They cannot establish
that every cited statement follows from the source. Check the linked lines
before relying on a claim.

For multi-part questions (80 or more characters, or explicit comparison,
trace or calculation cues), the Worker requests a short verbatim excerpt
for every claim. It maps each excerpt to a unique source chunk before
displaying the claim. A missing or ambiguous match can leave a partial
answer. This uses one generation call. Signed-in chat can include up to
12 chunks, including same-file helper definitions up to two calls away,
file-level constants and relevant JSX or TSX controls. These are heuristic
lookups. Dynamic dispatch and unindexed formats such as SQL can leave gaps.
A citation shows where an excerpt came from. It cannot verify every inference,
so check the definition, branch conditions and constants together.
