# Full workspace on a single Linux server

This deployment runs the Next.js workspace, FastAPI, an RQ worker,
PostgreSQL with pgvector, Redis and Ollama behind Caddy. It serves one
HTTPS origin. Only Caddy publishes ports. The [cloud workspace](https://getrepomind.pages.dev/) runs independently.

## Before deployment

- Use a dedicated Linux VM with Docker Engine, Compose v2 or later,
  Python 3, curl and Git. For a small pilot, check availability of
  [Oracle Always Free A1](https://docs.oracle.com/en-us/iaas/Content/FreeTier/freetier_topic-Always_Free_Resources.htm)
  in the home region. Check remaining **Always Free** allocation and the
  cost estimate before provisioning. Trial credits expire. Idle VMs may
  be reclaimed. The model and indexes compete for CPU on small instances.
- Point a stable DNS hostname you control to the VM. Permit inbound TCP 80
  and 443 for Caddy and restrict SSH to administrators. Keep database, cache,
  API, Next, Ollama and monitoring ports off the public network.
- Treat the VM, database volumes and backups as private source storage.
  Protect admin access, enable encryption and plan backup retention and
  restoration. Monitor disk, memory and queue depth. Four pending jobs and
  one worker limit concurrency, but do not cap cumulative storage per user.
  Restrict participation during the pilot if capacity is limited.

## Register and start

On the administrator's computer, run the following with the real hostname.

```sh
python3 deploy/register.py workspace.example.org
```

Open the printed one-time loopback URL on the same computer. Review and
approve a **public** GitHub App. GitHub grants read-only Contents, Metadata
and Pull requests within each installation. Push webhooks enable sync.
The [manifest flow](https://docs.github.com/en/apps/sharing-github-apps/registering-a-github-app-from-a-manifest)
writes a new mode-600 `deploy/.env` with generated credentials. The
registration helper discards the unused App private key. It never replaces
an existing configuration. Keep the file out of source control, chat,
build contexts and logs.

Check out the reviewed commit on the VM. Transfer only the protected
configuration over a verified SSH connection. From the checkout on the VM,
run `bash deploy/up.sh`. The script builds both images, downloads the local
Qwen model, applies migrations, starts services and verifies that HTTPS
reports GitHub authentication enabled. Only the backend and worker receive
GitHub secrets. If an existing App is used, configure the same variables
listed in [GitHub workspaces](../docs/github.md), replacing WORKSPACE_ORIGIN
with WORKSPACE_HOST (hostname only) and adding POSTGRES_PASSWORD (random hex).
Set the callback to `https://HOST/api/v1/auth/callback` and the webhook
to `https://HOST/api/v1/github/webhook`.

Use `docker compose --env-file deploy/.env -f deploy/compose.yaml ps`
to check service status. Stop with the same command replacing `ps` with
`down`. Keep named volumes for database, queue, certificates and models.
Back up the database and configuration before upgrades. Changing the password
in the environment alone does not rotate an initialized PostgreSQL role.

## Verify

Run `bash deploy/check.sh --config-only` to validate Compose locally.
The ARM workflow builds the containers, checks a disposable HTTPS workspace
and tests anonymous denial, OAuth redirect, worker registration and encoding.
The test adds `compose.ci.yaml` to publish HTTPS on an ephemeral loopback
port. Curl connects to that port while verifying the certificate and OAuth
redirect for `https://localhost`. Production continues to use ports 80 and 443.
The workflow uses synthetic credentials. It does not provision a VM or use a live
GitHub session. On the deployed origin complete **Continue with GitHub**,
choose **Manage GitHub access**, install for a test repository, import its URL,
search a known symbol, ask a question and open a citation. Confirm another
account cannot read it, then remove the test snapshot and sign out. Confirm a
signed push reaches the webhook before relying on automatic synchronization.
