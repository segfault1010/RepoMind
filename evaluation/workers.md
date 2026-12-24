# Parallel indexing and recovery

## Operating the pool

Start the local app with `make dev`. Run `make worker` once per additional
consumer in separate terminals. Use the same PostgreSQL database and a
dedicated Redis database across this pool. Each RQ process has its own ID
and handles one job at a time. Stop old consumers before upgrading the API.
Allow memory for a separate encoder per active import and watch GitHub rate
limits when adding consumers.

Imports and syncs default to normal priority. To prioritize an import, send
`{"url":"https://github.com/pypa/sampleproject","priority":"high"}` to
`POST /api/v1/repos`. For a sync, use `POST /api/v1/repos/1/sync?priority=high`
with the repository's ID. Workers check `repomind-imports-high` before
`repomind-imports`. Running work continues. Sustained high-priority traffic
can delay normal jobs.

Set `INDEXING_CAPACITY` in the root `.env` and restart the API to change the
limit of 32 queued and running jobs combined (range 1–1000). A PostgreSQL
transaction advisory lock serializes admission across API processes.
Rejections return HTTP 429 with `Retry-After: 15` and roll back any new
repository. Duplicate submissions for a busy repository return 409. Only a
worker that locks a still-queued run can start it. A duplicate delivery
cannot repeat a download or publish a second snapshot.

## Failures and retries

The API checks RQ every 15 seconds, even when no worker survives. RQ monitors
busy jobs every 10 seconds and normally grants a 70-second execution lease.
Expired executions move to the queue's failed-job registry. The API marks
interrupted runs failed and deletes unpublished files and their chunks.
An existing active snapshot stays searchable. Failed RQ entries have a
seven-day retention setting. Database run history survives registry expiry.
Redis and PostgreSQL commits are separate. If a producer disappears between
them or Redis loses the job, the fallback deadline is 31 minutes from
creation or start. Recovery requires the API and its stores to be available.

Restore service, then resubmit the URL for a failed initial import or choose
**Sync** for a failed update. Each retry creates a new run. Replaying a
terminal run ID is a no-op. The API status endpoint gives the failure
message for the latest run. Use `GET /api/v1/repos/{id}/status`.

## Monitoring

Run Prometheus and Grafana on the same host as FastAPI. Put `prometheus`
and `grafana` on PATH. Use a Grafana distribution that includes its Prometheus
data source. Set `GRAFANA_HOME` to the extracted Grafana directory if it
differs from `/usr/share/grafana`. Set `GF_SECURITY_ADMIN_PASSWORD` before
first launch to choose the local admin password. Run `make monitor` and
sign in as admin at [Grafana](http://127.0.0.1:3001). State is stored in
`.local/monitoring`. Ctrl+C stops both services.

- **RepoMind / Indexing** shows workers with a heartbeat in the past minute,
  capacity usage, waiting entries and processing stages.
- **RepoMind / Recovery** shows scrape health, RQ failures by priority,
  failed runs and ready runs. These are gauges of retained records.
  A finished sync with no changes also counts as ready.

[Prometheus](http://127.0.0.1:9090) scrapes the local
[metrics endpoint](http://127.0.0.1:8000/metrics) every ten seconds.
An unavailable datastore causes a failed scrape. Check scrape health before
interpreting an empty chart. The endpoint exposes aggregate counts only.

## Concurrent indexing benchmark

Run `make benchmark-workers` with a local `redis-server` executable and a
PostgreSQL role that can create databases. It uses a private Unix socket,
a disposable database, real RQ worker processes, parser, BGE and pgvector.
GitHub responses are deterministic fixtures. Each batch submits six
repositories of eight Python files each, measures time through the final
ready status and checks overlapping run timestamps.

| Workers | Peak concurrent runs | Batch time | Jobs per second |
| ---: | ---: | ---: | ---: |
| 1 | 1 | 2.25 s | 2.67 |
| 2 | 2 | 1.43 s | 4.19 |

On the same local machine, a second consumer reduced batch time by 36%.
These single-batch measurements include API polling and process overhead.
They do not estimate live GitHub throughput, sustained load or multi-host
scaling. A high-priority job submitted second completed before the first
normal job started.

For the crash test the benchmark pauses after parsing commits, kills the
only worker and has its child exit without cleanup. The API detected the
abandoned execution and removed the partial snapshot in 82.91 seconds.
The RQ failed registry retained the job ID. A replacement worker published
a fresh run for the same repository. The integration suite separately tests
concurrent duplicate deliveries and six submissions racing for one free slot.
