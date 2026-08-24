import {
  CLOUD_V1_RESOURCES,
  type FieldPolicy,
  type ModelAllowlist,
  type OdooTransport,
  readCloudV1Resource,
} from "@erpipe/core";
import { type McpServer, ResourceTemplate } from "@modelcontextprotocol/sdk/server/mcp.js";

const RESOURCE_METADATA = {
  mimeType: "application/json",
  annotations: { audience: ["assistant" as const], priority: 0.8 },
};

export function registerResources(
  server: McpServer,
  transport: OdooTransport | null,
  fieldPolicy: FieldPolicy,
  modelAllowlist?: ModelAllowlist,
): void {
  const read = async (uri: URL) => ({
    contents: [
      {
        uri: uri.href,
        mimeType: "application/json",
        text: await readCloudV1Resource(uri, {
          transport,
          fieldPolicy,
          modelAllowlist,
          instance: "default",
        }),
      },
    ],
  });

  for (const resource of CLOUD_V1_RESOURCES) {
    const config = { ...RESOURCE_METADATA, description: resource.description };
    if (resource.template) {
      server.registerResource(
        resource.name,
        new ResourceTemplate(resource.uri, { list: undefined }),
        config,
        async (uri) => read(uri),
      );
    } else {
      server.registerResource(resource.name, resource.uri, config, read);
    }
  }
}
