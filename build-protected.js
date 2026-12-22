const fs = require('fs');
const path = require('path');
const { execSync } = require('child_process');
const JavaScriptObfuscator = require('javascript-obfuscator');

const rootDir = __dirname;
const stageDir = path.join(rootDir, 'build-stage');

fs.rmSync(stageDir, { recursive: true, force: true });
fs.mkdirSync(stageDir, { recursive: true });

const copyFiles = [
  'index.html',
  'styles.css',
  'newtab.html',
  'offline.html',
  'profile.html',
  'bookmark.html',
  'password-save.html',
  'extensions.html',
  'extensions-manager.html',
  'suggestions.html',
  'zoom.html'
];

for (const file of copyFiles) {
  fs.copyFileSync(path.join(rootDir, file), path.join(stageDir, file));
}

const pkg = JSON.parse(fs.readFileSync(path.join(rootDir, 'package.json'), 'utf8'));
delete pkg.build;
delete pkg.devDependencies;
fs.writeFileSync(path.join(stageDir, 'package.json'), JSON.stringify(pkg, null, 2), 'utf8');

fs.cpSync(path.join(rootDir, 'assets'), path.join(stageDir, 'assets'), { recursive: true });

const jsFiles = ['main.js', 'preload.js', 'view-preload.js', 'renderer.js'];
const obfOptions = {
  compact: true,
  controlFlowFlattening: false,
  deadCodeInjection: false,
  debugProtection: false,
  disableConsoleOutput: false,
  identifierNamesGenerator: 'hexadecimal',
  renameGlobals: false,
  selfDefending: false,
  stringArray: true,
  stringArrayEncoding: ['base64'],
  stringArrayThreshold: 0.75,
  transformObjectKeys: false,
  unicodeEscapeSequence: false
};

for (const file of jsFiles) {
  const src = fs.readFileSync(path.join(rootDir, file), 'utf8');
  const obfuscated = JavaScriptObfuscator.obfuscate(src, obfOptions).getObfuscatedCode();
  fs.writeFileSync(path.join(stageDir, file), obfuscated, 'utf8');
}

execSync('npx electron-builder --win --config.directories.app=build-stage', {
  cwd: rootDir,
  stdio: 'inherit'
});

fs.rmSync(stageDir, { recursive: true, force: true });
