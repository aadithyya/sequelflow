import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const root = process.cwd();
const manifest = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8')) as {
  main: string;
  activationEvents: string[];
  contributes: { commands: Array<{ command: string }> };
};
const extensionSource = readFileSync(path.join(root, 'src', 'extension', 'extension.ts'), 'utf8');

const registered = [...extensionSource.matchAll(/register\('([^']+)'/g)]
  .map((match) => match[1])
  .filter((command): command is string => typeof command === 'string')
  .sort();
const contributed = manifest.contributes.commands.map((entry) => entry.command).sort();

describe('extension manifest', () => {
  it('registers exactly the contributed commands', () => {
    expect(registered).toEqual(contributed);
  });

  it('loads the bundled extension entry point', () => {
    expect(manifest.main).toBe('./dist/extension.js');
  });

  it('activates for SQL documents and the workbench command', () => {
    expect(manifest.activationEvents).toContain('onLanguage:sql');
    expect(manifest.activationEvents).toContain('onCommand:sequelflow.openWorkbench');
  });
});
