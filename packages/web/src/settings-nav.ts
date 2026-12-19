import type { InstalledTool } from './types';

function resolveConfigureOrder(tool: InstalledTool): number {
  const order = tool.manifest.configure?.order;
  return typeof order === 'number' && Number.isFinite(order) ? order : 0;
}

export function sortConfigurableTools(tools: InstalledTool[]): InstalledTool[] {
  return tools
    .map((tool, index) => ({ tool, index, order: resolveConfigureOrder(tool) }))
    .sort((a, b) => a.order - b.order || a.index - b.index)
    .map((entry) => entry.tool);
}

export function groupSettingsTools(tools: InstalledTool[]): {
  globalTools: InstalledTool[];
  pluginTools: InstalledTool[];
  orderedTools: InstalledTool[];
} {
  const configurableTools = tools.filter((t) => Boolean(t.manifest.configure));
  const globalTools = sortConfigurableTools(
    configurableTools.filter((t) => t.manifest.mode === 'config')
  );
  const pluginTools = sortConfigurableTools(
    configurableTools.filter((t) => t.manifest.mode !== 'config')
  );
  return {
    globalTools,
    pluginTools,
    orderedTools: [...globalTools, ...pluginTools],
  };
}
