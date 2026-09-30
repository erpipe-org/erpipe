import { normalizeCloudflareAccess } from "@erpipe/core";

/** Both variables must be supplied together; empty or partial configuration fails closed. */
export function cloudflareAccessFromEnv(env: {
  CF_ACCESS_CLIENT_ID?: string;
  CF_ACCESS_CLIENT_SECRET?: string;
}) {
  return normalizeCloudflareAccess(
    env.CF_ACCESS_CLIENT_ID === undefined && env.CF_ACCESS_CLIENT_SECRET === undefined
      ? undefined
      : { clientId: env.CF_ACCESS_CLIENT_ID, clientSecret: env.CF_ACCESS_CLIENT_SECRET },
  );
}
