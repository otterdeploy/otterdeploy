# Deploy hooks

A service built from source can run commands around each deploy, set under Settings → Deploy hooks or as `preDeploy` and `postDeploy` in the manifest. Every command runs in its own container off the freshly built image, on the project's network, with the service's own environment.

The order is: build → pre-deploy commands → start the new version → post-deploy commands.

| | Runs | If a command fails |
|---|---|---|
| **Pre-deploy** | Before the new version starts. Put database migrations here. | The deploy fails. The old version keeps running, and restarts still use its image. |
| **Post-deploy** | Once the new version is live. | The app stays live. |

Either way, that service then **stops deploying until somebody confirms the repair**.

## Why deploys wait after a failure

A hook usually changes a database, and otterdeploy cannot undo that. A command that failed may have done half its work, and running it again could make things worse. So otterdeploy stores that a command is about to start, then how it ended, and:

- never runs a deployment's hooks a second time;
- treats a command it lost sight of (the builder was restarted or cancelled) as unknown, not as finished;
- holds the service's next deploy until a person has looked.

A rollout that fails after every hook succeeded holds nothing back: there is nothing to repair. A preview's hooks never hold back production, or the other way round.

## Confirming a repair

1. Open the failed deployment and read its log. The container of a failed command is kept, named `otterhook-<phase>-<deployment>-<number>`.
2. Check the database: which migrations are recorded, and is anything still running?
3. Repair it, or make sure nothing was saved.
4. On the deployment, write what you checked or repaired and choose **Allow deploys again**. It is refused while a hook container is still running.
5. Deploy again.

Confirming records who did it and why, and removes the kept containers. It needs permission to deploy, and is available in the API as `POST /projects/{projectId}/deployments/{deploymentId}/confirm-recovery`.

## Several services, one database

Hooks of one project run one at a time; a second service waits for the first to finish. That does not cover a database shared by several projects, or changed from outside: use your migration tool's own lock for those.

## Writing safe migrations

- Keep the old version working while the new schema is in place: add first, move data, and remove old columns in a later deploy.
- Let the migration tool commit its record in the same transaction as the change where it can.
- Rolling back to an older image does not roll back the database.
