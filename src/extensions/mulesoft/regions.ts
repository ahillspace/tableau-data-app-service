import { ServiceError } from "../../platform/errors.ts";
import type { ProviderOperation } from "../provider.ts";
/** Verified same-path regional REST variants retain separate exact-host readiness gates. */
export function mulesoftEuRestOperations(
  operations: readonly ProviderOperation[],
): ProviderOperation[] {
  return operations
    .filter(
      (o) => !o.name.startsWith("mulesoft.exchange.") && !o.name.startsWith("mulesoft.monitoring."),
    )
    .map((operation) => ({
      ...operation,
      name: operation.name.replace(/^mulesoft\./, "mulesoft.eu."),
      description: `EU control plane. ${operation.description}`,
      requirements: {
        ...operation.requirements,
        apiHosts:
          operation.requirements?.apiHosts?.map((h) =>
            h.replace("https://anypoint.mulesoft.com", "https://eu1.anypoint.mulesoft.com"),
          ) ?? [],
      },
      run(context) {
        return operation.run({
          ...context,
          upstream: {
            request(request) {
              if (!request.host || !operation.requirements?.apiHosts?.includes(request.host))
                throw new ServiceError(
                  400,
                  "mulesoft-region-host-mismatch",
                  "Unexpected regional source host",
                );
              return context.upstream.request({
                ...request,
                host: request.host.replace(
                  "https://anypoint.mulesoft.com",
                  "https://eu1.anypoint.mulesoft.com",
                ),
              });
            },
          },
        });
      },
    }));
}
