// Files that carry the package version, shared by sync-version (writes) and release-check (verifies).

export const PLUGIN_MANIFESTS = [
  'plugins/codex/plugin.json',
  'plugins/codex/.codex-plugin/plugin.json',
  'plugins/claude/.claude-plugin/plugin.json',
  'plugins/antigravity/plugin.json',
];

/** The MCP Registry entry: its version and its npm package's version. */
export const SERVER_JSON = 'server.json';

export const TRAY_CSPROJ = 'tray/windows/AgentMuxTray.csproj';
export const TRAY_MANIFEST = 'tray/windows/app.manifest';

/** A Windows assembly identity version has four numbers: x.y.z.0, without a prerelease tag. */
export function trayManifestVersion(version) {
  const [major, minor, patch] = version.split(/[-+]/)[0].split('.');
  return [major, minor, patch, '0'].join('.');
}
