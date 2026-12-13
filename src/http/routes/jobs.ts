import type { FastifyInstance } from "fastify";
import { caller, readBearer } from "../auth.ts";
import { captureJsonBodies, limitQuery, objectBody, param, query } from "../request.ts";
import type { Services } from "../services.ts";

export function jobRoutes(app: FastifyInstance, services: Services): void {
  const { jobs, identity } = services;
  // Job payload settings must not constrain other services on the shared HTTP server.
  const bodyLimit = Math.max(jobs.limits.inputBytes, jobs.limits.resultBytes) + 64 * 1024;

  app.register(async (scope) => {
    const jsonBody = captureJsonBodies(scope);

    scope.post("/v1/jobs", { bodyLimit }, async (request, reply) => {
      const principal = await caller(identity, request);
      const body = objectBody(request);
      const { job, created } = await jobs.submit(
        principal,
        {
          handler: body.handler as string,
          definitionId: (body.definitionId ?? body.definition) as string,
          input: body.input,
          submissionKey: (body.submissionKey ?? body.key) as string,
        },
        jsonBody(request),
      );
      return reply.status(created ? 201 : 200).send({ job, created });
    });

    scope.get("/v1/jobs", async (request) => {
      const principal = await caller(identity, request);
      const state = query(request, "state");
      const limit = limitQuery(request);
      const before = query(request, "before");
      return {
        jobs: await jobs.listOwn(principal, {
          ...(state ? { state } : {}),
          ...(limit ? { limit } : {}),
          ...(before ? { before } : {}),
        }),
      };
    });

    scope.get("/v1/jobs/:id", async (request) => ({
      job: await jobs.get(await caller(identity, request), param(request, "id")),
    }));

    scope.get("/v1/jobs/:id/result", async (request) => ({
      result: await jobs.result(await caller(identity, request), param(request, "id")),
    }));

    scope.post("/v1/jobs/:id/cancel", async (request) => ({
      job: await jobs.cancelOwn(await caller(identity, request), param(request, "id")),
    }));

    // The external task presents the verifier the service issued for this wait, in the service's bearer header.
    scope.post("/v1/jobs/callbacks/:id", { bodyLimit }, async (request, reply) => {
      await jobs.callback(
        param(request, "id"),
        readBearer(request),
        request.body ?? null,
        jsonBody(request),
      );
      return reply.status(202).send({ accepted: true });
    });
  });
}
