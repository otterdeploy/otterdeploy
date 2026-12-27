import { matchError } from "better-result";

import { DatabaseHostingError } from "../../database-hosting";
import { requirePermission } from "../../index";
import {
  createPostgresResourceStream,
  restartDatabaseResource,
  setPostgresExtensions,
  setPostgresExtraEnvKey,
  setPostgresPublic,
  unsetPostgresExtraEnvKey,
  validatePostgresCreate,
} from "./handlers";
import { postgresDraftCredentialsHandler } from "./router-resource-postgres-draft";
import { postgresSetPlacementHandler } from "./router-resource-postgres-placement";
import { postgresRotatePasswordHandler } from "./router-resource-postgres-rotate";

export const postgresResourceRouter = {
  // Streaming create. Pre-flight validation (project lookup + name
  // conflict) happens BEFORE the stream opens. Those failures throw
  // matched oRPC errors. Once the generator runs, runtime failures
  // surface as `error` events the wizard renders alongside the
  // already-completed steps.
  create: requirePermission({
    database: ["create"],
  }).project.resource.database.postgres.create.handler(
    // Eager prelude. Everything that should land in the audit wide
    // event has to run BEFORE we return the generator. Once that
    // happens oRPC sets up the streaming response, hono's `next()`
    // resolves, and evlog flushes. Anything log.set() inside the
    // generator body gets dropped with a warning.
    async ({ input, context, errors }) => {
      context.log.set({
        target: {
          type: "resource",
          kind: "postgres",
          projectId: input.projectId,
          name: input.name,
        },
      });

      const validation = await validatePostgresCreate({
        projectId: input.projectId,
        organizationId: context.activeOrganizationId,
        name: input.name,
        hostResourceId: input.hostResourceId,
        placementServerId: input.placementServerId,
        engine: input.engine,
      });
      if (validation.isErr()) {
        // DatabaseHostingError is a plain Error subclass, not a TaggedError,
        // so it can't ride matchError's tag map: check it first.
        if (validation.error instanceof DatabaseHostingError) {
          throw errors.HOST_UNUSABLE({ data: { reason: validation.error.message } });
        }
        throw matchError(validation.error, {
          ProjectNotFoundError: () => errors.NOT_FOUND(),
          PostgresResourceConflictError: () => errors.CONFLICT(),
          UnknownPlacementServerError: (e) => errors.INVALID_INPUT({ message: e.message }),
          HostedDatabasePlacementError: (e) => errors.INVALID_INPUT({ message: e.message }),
          DatabaseServerRequiredError: (e) => errors.INVALID_INPUT({ message: e.message }),
          PlacementNeedsSwarmError: (e) => errors.PLACEMENT_UNSUPPORTED({ message: e.message }),
          // This route's input carries no environment, so a create here always
          // lands in main and cannot name a foreign one. Mapped for the type's
          // sake, as the not-found it would be.
          ResourceEnvironmentNotFoundError: (e) => errors.NOT_FOUND({ message: e.message }),
        });
      }

      // The resource id only exists after the db-record step yields,
      // long after the wide event flushed. Clients still receive it
      // via the `created` event payload.
      return createPostgresResourceStream(
        {
          ...input,
          projectId: input.projectId,
          organizationId: context.activeOrganizationId,
          host: validation.value.host,
          placementServerId: validation.value.placementServerId,
          connectionLimit: input.connectionLimit ?? null,
          project: validation.value.project,
        },
        context.log,
      );
    },
  ),

  draftCredentials: postgresDraftCredentialsHandler,

  setPublic: requirePermission({
    database: ["update"],
  }).project.resource.database.postgres.setPublic.handler(async ({ input, context, errors }) => {
    context.log.set({
      target: {
        type: "resource",
        kind: "postgres",
        id: input.resourceId,
        projectId: input.projectId,
      },
    });
    const result = await setPostgresPublic(
      {
        projectId: input.projectId,
        resourceId: input.resourceId,
        publicEnabled: input.publicEnabled,
        organizationId: context.activeOrganizationId,
      },
      context.log,
    );
    if (result.isErr()) {
      throw matchError(result.error, {
        ProjectNotFoundError: () => errors.NOT_FOUND(),
        PostgresResourceNotFoundError: () => errors.NOT_FOUND(),
        // The message explains WHY a shared server can't be published for one
        // database, which is the part the operator needs.
        HostedDatabaseNotPublishableError: (e) => errors.NOT_PUBLISHABLE({ message: e.message }),
      });
    }
    return result.value;
  }),

  setPlacement: postgresSetPlacementHandler,

  rotatePassword: postgresRotatePasswordHandler,

  restart: requirePermission({
    database: ["update"],
  }).project.resource.database.postgres.restart.handler(async ({ input, context, errors }) => {
    context.log.set({
      target: {
        type: "resource",
        kind: "postgres",
        id: input.resourceId,
        projectId: input.projectId,
      },
    });
    const result = await restartDatabaseResource(
      {
        projectId: input.projectId,
        resourceId: input.resourceId,
        organizationId: context.activeOrganizationId,
      },
      context.log,
    );
    if (result.isErr()) {
      throw matchError(result.error, {
        ProjectNotFoundError: () => errors.NOT_FOUND(),
        PostgresResourceNotFoundError: () => errors.NOT_FOUND(),
      });
    }
    return result.value;
  }),

  setExtensions: requirePermission({
    database: ["update"],
  }).project.resource.database.postgres.setExtensions.handler(
    async ({ input, context, errors }) => {
      context.log.set({
        target: {
          type: "resource",
          kind: "postgres",
          id: input.resourceId,
          projectId: input.projectId,
        },
      });
      const result = await setPostgresExtensions(
        {
          projectId: input.projectId,
          resourceId: input.resourceId,
          extensions: input.extensions,
          organizationId: context.activeOrganizationId,
        },
        context.log,
      );
      if (result.isErr()) {
        throw matchError(result.error, {
          ProjectNotFoundError: () => errors.NOT_FOUND(),
          PostgresResourceNotFoundError: () => errors.NOT_FOUND(),
          IncompatibleExtensionsError: (e) => errors.INVALID_INPUT({ message: e.message }),
        });
      }
      return result.value;
    },
  ),

  setExtraEnv: requirePermission({
    database: ["update"],
  }).project.resource.database.postgres.setExtraEnv.handler(async ({ input, context, errors }) => {
    context.log.set({
      target: {
        type: "resource",
        kind: "postgres",
        id: input.resourceId,
        projectId: input.projectId,
      },
      envKey: input.key,
    });
    const result = await setPostgresExtraEnvKey(
      {
        projectId: input.projectId,
        resourceId: input.resourceId,
        key: input.key,
        value: input.value,
        organizationId: context.activeOrganizationId,
      },
      context.log,
    );
    if (result.isErr()) {
      throw matchError(result.error, {
        ProjectNotFoundError: () => errors.NOT_FOUND(),
        PostgresResourceNotFoundError: () => errors.NOT_FOUND(),
      });
    }
    return result.value;
  }),

  unsetExtraEnv: requirePermission({
    database: ["update"],
  }).project.resource.database.postgres.unsetExtraEnv.handler(
    async ({ input, context, errors }) => {
      context.log.set({
        target: {
          type: "resource",
          kind: "postgres",
          id: input.resourceId,
          projectId: input.projectId,
        },
        envKey: input.key,
      });
      const result = await unsetPostgresExtraEnvKey(
        {
          projectId: input.projectId,
          resourceId: input.resourceId,
          key: input.key,
          organizationId: context.activeOrganizationId,
        },
        context.log,
      );
      if (result.isErr()) {
        throw matchError(result.error, {
          ProjectNotFoundError: () => errors.NOT_FOUND(),
          PostgresResourceNotFoundError: () => errors.NOT_FOUND(),
        });
      }
      return result.value;
    },
  ),
};
