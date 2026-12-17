import { readFile, writeFile } from 'node:fs/promises';
import { PLUGIN_MANIFESTS, SERVER_JSON, TRAY_CSPROJ, TRAY_MANIFEST, trayManifestVersion } from './versions.mjs';

const pkg = JSON.parse(await readFile('package.json', 'utf8'));
const version = pkg.version;

if (!/^\d+\.\d+\.\d+(?:[-+].+)?$/.test(version ?? '')) {
  throw new Error('package.json has an invalid version: ' + JSON.stringify(version));
}

for (const path of PLUGIN_MANIFESTS) {
  const value = JSON.parse(await readFile(path, 'utf8'));
  value.version = version;
  await writeFile(path, JSON.stringify(value, null, 2) + '\n', 'utf8');
}

const marketplacePath = '.claude-plugin/marketplace.json';
const marketplace = JSON.parse(await readFile(marketplacePath, 'utf8'));
if (!Array.isArray(marketplace.plugins) || !marketplace.plugins[0]) {
  throw new Error('Claude marketplace does not contain the agentmux plugin entry');
}
marketplace.plugins[0].version = version;
await writeFile(
  marketplacePath,
  JSON.stringify(marketplace, null, 2) + '\n',
  'utf8',
);

for(const path of ['plugins/codex/mcp.json','plugins/codex/.mcp.json','plugins/claude/.mcp.json','plugins/antigravity/mcp_config.json']){
  const value=JSON.parse(await readFile(path,'utf8'));
  if(!value.mcpServers?.agentmux)throw new Error('Missing AgentMux MCP server in '+path);
  value.mcpServers.agentmux.args=['-y',pkg.name+'@'+version];
  await writeFile(path,JSON.stringify(value,null,2)+'\n','utf8');
}

const server = JSON.parse(await readFile(SERVER_JSON, 'utf8'));
if (!Array.isArray(server.packages) || !server.packages[0]) throw new Error(SERVER_JSON + ' has no package entry');
server.version = version;
server.packages[0].version = version;
await writeFile(SERVER_JSON, JSON.stringify(server, null, 2) + '\n', 'utf8');

// The tray executable carries the package version: <Version> in its project, x.y.z.0 in its manifest.
const csproj = await readFile(TRAY_CSPROJ, 'utf8');
if (!/<Version>[^<]*<\/Version>/.test(csproj)) throw new Error(TRAY_CSPROJ + ' has no <Version> element');
await writeFile(TRAY_CSPROJ, csproj.replace(/<Version>[^<]*<\/Version>/, '<Version>' + version + '</Version>'), 'utf8');
const manifest = await readFile(TRAY_MANIFEST, 'utf8');
const identity = /(<assemblyIdentity\b[^>]*?\bversion=")[^"]*(")/;
if (!identity.test(manifest)) throw new Error(TRAY_MANIFEST + ' has no assemblyIdentity version');
await writeFile(TRAY_MANIFEST, manifest.replace(identity, '$1' + trayManifestVersion(version) + '$2'), 'utf8');

console.log('Synced native plugin manifests, the MCP Registry entry, the tray version and pinned MCP launchers to '+version+'.');
