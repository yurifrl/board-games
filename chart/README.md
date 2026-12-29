# Board Games Helm chart

The catalog is stored in Postgres (`databaseSecretName`, a Secret with
`DATABASE_URL`; migrations run on startup), and everything else on a PVC mounted
at `/data`. Only the worker sidecar and the optional admin UI need access to
Obsidian. The page keeps serving the last successful sync when Obsidian is
unavailable.

## Obsidian connection

Set `obsidianApiUrl` to the Obsidian Local REST API base URL without a trailing
slash. The default, `http://obsidian.obsidian.svc:27124`, reaches the in-cluster
proxy. The browser desktop on port 3000 is a separate endpoint.

The chart passes this value as `OBSIDIAN_API_URL` to the worker, the admin UI
and the box-art WorkflowTemplate. Store `OBSIDIAN_API_KEY` and
`AUTH_SECRET` in the Secret named by `secretName` (default `board-games`).

## Inventory sync

Set `worker.inventoryFolder` and `worker.usersNote` to paths inside the vault.
See [example inventory notes](examples/inventory/) for the frontmatter format.

- The worker sidecar syncs on startup and every `worker.intervalSeconds` seconds.
- Set `worker.workflow.enabled=true` to also sync right after each successful
  vault sync in `worker.workflow.obsidianNamespace`: an argo-events Sensor calls
  `POST board-games-worker:8090/sync`.
