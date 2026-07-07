const tools = new Map();
let agentEnabled = false;

export function registerTool(tool) {
  if (!tool || typeof tool.name !== "string") {
    throw new Error("Agent tools need a string name");
  }

  if (typeof tool.handler !== "function") {
    throw new Error(`Agent tool "${tool.name}" needs a handler function`);
  }

  tools.set(tool.name, {
    name: tool.name,
    description: tool.description || "",
    inputSchema: tool.inputSchema || {},
    handler: tool.handler
  });
}

export function listTools() {
  return Array.from(tools.values()).map(({ handler, ...publicTool }) => {
    return publicTool;
  });
}

export async function runTool(name, input, context = {}) {
  const tool = tools.get(name);

  if (!tool) {
    throw new Error(`Unknown agent tool: ${name}`);
  }

  return tool.handler(input, context);
}

export function getAgentManifest() {
  return {
    enabled: agentEnabled,
    tools: listTools()
  };
}

export function setAgentEnabled(enabled) {
  agentEnabled = Boolean(enabled);
}
