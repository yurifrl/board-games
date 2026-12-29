# Board Games Helm chart

The catalog is stored in Postgres (`databaseSecretName`, a Secret with
`DATABASE_URL`; migrations run on startup), and everything else on a PVC mounted
at `/data`. Only the worker sidecar and the optional admin UI need access to
the vault. The page keeps serving the last successful sync when Obsidian is
unavailable.

## Vault connection

The vault is read and written through its GitHub repository, so no running
Obsidian is needed. Set `obsidian.repo` to `owner/name`, and put a token that can
read and write it under `GITHUB_TOKEN` in the Secret named by
`obsidian.secretName` (default `board-games-vault`). The worker, admin UI and
box-art WorkflowTemplate use both. `AUTH_SECRET` lives in the Secret named by
`secretName` (default `board-games`).

## Inventory sync

Set `worker.inventoryFolder` and `worker.usersNote` to paths inside the vault.
See [example inventory notes](examples/inventory/) for the frontmatter format.

- The worker sidecar syncs on startup and every `worker.intervalSeconds` seconds.
- To publish a push at once, have the repository's push webhook end in
  `POST board-games-worker:8090/sync`. The endpoint is cluster-internal.
- `worker.workflow.enabled=true` installs the on-demand box-art
  WorkflowTemplate.
