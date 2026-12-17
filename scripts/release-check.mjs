import { readFile } from 'node:fs/promises';
import { PLUGIN_MANIFESTS, SERVER_JSON, TRAY_CSPROJ, TRAY_MANIFEST, trayManifestVersion } from './versions.mjs';

const pkg = JSON.parse(await readFile('package.json', 'utf8'));
const errors = [];

const expectedPackageName = "@jiho.ko/agentmux";
if (pkg.name !== expectedPackageName) {
  errors.push(
    'package.json name must be ' +
      JSON.stringify(expectedPackageName) +
      ', got ' +
      JSON.stringify(pkg.name) +
      '.',
  );
}

if (pkg.private) {
  errors.push('package.json must not set private=true for a public release.');
}

if (pkg.publishConfig?.access !== 'public') {
  errors.push('publishConfig.access must be "public".');
}

const expectedRepo = 'git+https://github.com/seaweedsoup98/agentmux.git';
if (pkg.repository?.url !== expectedRepo) {
  errors.push(
    'repository.url must exactly match ' +
      expectedRepo +
      ' for npm trusted publishing.',
  );
}

if (pkg.bin?.agentmux !== 'dist/index.js') {
  errors.push('bin.agentmux must point to dist/index.js.');
}

const changelog = await readFile('CHANGELOG.md', 'utf8');
if (!changelog.split(/\r?\n/).includes('## ' + pkg.version)) {
  errors.push(
    'CHANGELOG.md must contain a "## ' + pkg.version + '" section.',
  );
}

for (const path of PLUGIN_MANIFESTS) {
  const manifest = JSON.parse(await readFile(path, 'utf8'));
  if (manifest.version !== pkg.version) {
    errors.push(
      path +
        ' version must match package.json (' +
        pkg.version +
        '), got ' +
        JSON.stringify(manifest.version) +
        '.',
    );
  }
}

const csprojVersion = /<Version>([^<]*)<\/Version>/.exec(await readFile(TRAY_CSPROJ, 'utf8'))?.[1];
if (csprojVersion !== pkg.version) {
  errors.push(TRAY_CSPROJ + ' <Version> must match package.json (' + pkg.version + '), got ' + JSON.stringify(csprojVersion) + '.');
}
const manifestVersion = /<assemblyIdentity\b[^>]*?\bversion="([^"]*)"/.exec(await readFile(TRAY_MANIFEST, 'utf8'))?.[1];
if (manifestVersion !== trayManifestVersion(pkg.version)) {
  errors.push(TRAY_MANIFEST + ' assemblyIdentity version must be ' + trayManifestVersion(pkg.version) + ', got ' + JSON.stringify(manifestVersion) + '.');
}

// The MCP Registry verifies the npm package by its mcpName and keeps descriptions to 100 characters.
const server = JSON.parse(await readFile(SERVER_JSON, 'utf8'));
const serverPackage = server.packages?.[0];
if (!pkg.mcpName || server.name !== pkg.mcpName) {
  errors.push(SERVER_JSON + ' name must equal package.json mcpName, got ' + JSON.stringify(server.name) + ' and ' + JSON.stringify(pkg.mcpName) + '.');
}
if (server.version !== pkg.version || serverPackage?.version !== pkg.version) {
  errors.push(SERVER_JSON + ' version and packages[0].version must match package.json (' + pkg.version + ').');
}
if (serverPackage?.registryType !== 'npm' || serverPackage?.identifier !== pkg.name) {
  errors.push(SERVER_JSON + ' packages[0] must be the npm package ' + pkg.name + '.');
}
if (typeof server.description !== 'string' || !server.description || server.description.length > 100) {
  errors.push(SERVER_JSON + ' description must have 1 to 100 characters.');
}

const claudeMarketplace = JSON.parse(
  await readFile('.claude-plugin/marketplace.json', 'utf8'),
);
if (claudeMarketplace.plugins?.[0]?.version !== pkg.version) {
  errors.push(
    '.claude-plugin/marketplace.json plugin version must match package.json (' +
      pkg.version +
      ').',
  );
}

for (const required of ['dist', 'plugins', '.agents', '.claude-plugin', 'README.md', 'CHANGELOG.md', 'LICENSE']) {
  if (!pkg.files?.includes(required)) {
    errors.push('package files[] is missing ' + JSON.stringify(required) + '.');
  }
}

const expectedSpec = pkg.name + '@' + pkg.version;

const setupText = await readFile('src/install/launch.ts', 'utf8');
if (
  !setupText.includes("packageJson.name") ||
  !setupText.includes("+ '@' + packageJson.version")
) {
  errors.push(
    'src/install/launch.ts must derive the npx package spec from package.json.name.',
  );
}
if (setupText.includes("'agentmux@latest'") || setupText.includes('"agentmux@latest"')) {
  errors.push('src/install/launch.ts still contains a stale unscoped agentmux@latest reference.');
}

for (const path of [
  'plugins/codex/mcp.json',
  'plugins/codex/.mcp.json',
  'plugins/claude/.mcp.json',
  'plugins/antigravity/mcp_config.json',
]) {
  const text = await readFile(path, 'utf8');
  if (!text.includes(expectedSpec)) {
    errors.push(
      path +
        ' must reference the published package as ' +
        JSON.stringify(expectedSpec) +
        '.',
    );
  }
}

const readme = await readFile('README.md', 'utf8');
if (!readme.includes(pkg.name + '@latest')) {
  errors.push('README.md must document the version-pinned published package spec.');
}
if (readme.includes('npx -y agentmux@latest')) {
  errors.push('README.md still contains the stale unscoped npm package spec.');
}

if (errors.length > 0) {
  console.error('Release check failed:\n');
  for (const error of errors) console.error('- ' + error);
  process.exit(1);
}

console.log(
  'Release metadata is internally consistent for ' +
    pkg.name +
    '@' +
    pkg.version +
    '.',
);
