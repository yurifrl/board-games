# Board Games Helm chart

The catalog serves data from a shared PVC mounted at `/data`. Only the sync
jobs and the optional admin UI need access to Obsidian. The catalog keeps
serving the last successful sync when Obsidian is unavailable.

## Obsidian connection

Set `obsidianApiUrl` to the Obsidian Local REST API base URL without a trailing
slash. The default, `http://obsidian.obsidian.svc:27124`, reaches the in-cluster
proxy. The browser desktop on port 3000 is a separate endpoint.

The chart passes this value as `OBSIDIAN_API_URL` to the startup sync, worker,
admin UI and both Argo WorkflowTemplates. Store `OBSIDIAN_API_KEY` and
`AUTH_SECRET` in the Secret named by `secretName` (default `board-games`).

## Inventory sync

Set `worker.inventoryFolder` and `worker.usersNote` to paths inside the vault.
See [example inventory notes](examples/inventory/) for the frontmatter format.

- By default the worker polls every `worker.intervalSeconds` seconds.
- Set `worker.workflow.enabled=true` to replace polling with an Argo Workflow
  triggered by successful vault syncs in `worker.workflow.obsidianNamespace`.
- In either mode, `worker.syncOnStart` controls the one-time sync on pod startup.
