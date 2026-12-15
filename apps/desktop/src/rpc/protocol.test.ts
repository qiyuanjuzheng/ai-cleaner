import Ajv2020 from 'ajv/dist/2020';
import addFormats from 'ajv-formats';
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const repoRoot = path.resolve(__dirname, '../../../..');
const schemaPath = path.join(repoRoot, 'protocol/rpc-v1.schema.json');
const inventorySchemaPath = path.join(repoRoot, 'protocol/inventory-v1.schema.json');
const inventoryCleanupSchemaPath = path.join(repoRoot, 'protocol/inventory-cleanup-v1.schema.json');
const fixturesPath = path.join(repoRoot, 'protocol/fixtures/rpc-v1-samples.json');
const rustSidecarPath = path.join(repoRoot, 'apps/desktop/src-tauri/src/sidecar.rs');
const rustRpcServerPath = path.join(repoRoot, 'crates/aicleaner-rpc/src/lib.rs');
const frontendClientPath = path.join(repoRoot, 'apps/desktop/src/rpc/client.ts');

describe('RPC v1 schema and cross-language contract conformance', () => {
  const schema = JSON.parse(fs.readFileSync(schemaPath, 'utf8'));
  const fixtures = JSON.parse(fs.readFileSync(fixturesPath, 'utf8'));

  const ajv = new Ajv2020({ strict: false, allErrors: true });
  addFormats(ajv);
  const validate = ajv.compile(schema);

  it('validates all shared request fixtures against rpc-v1.schema.json', () => {
    expect(fixtures.requests.length).toBeGreaterThan(0);
    for (const req of fixtures.requests) {
      const ok = validate(req);
      expect(ok, JSON.stringify(validate.errors)).toBe(true);
    }
  });

  it('accepts only a scan, client, and project identity for project exclusion', () => {
    const request = { jsonrpc: '2.0', id: 1, method: 'excluded.addProject' };
    const params = { scanId: 'scan', clientId: 'codex', projectId: 'workspace:/home/projects/sample' };
    expect(validate({ ...request, params })).toBe(true);
    expect(validate({ ...request, params: { ...params, clientId: '' } })).toBe(false);
    expect(validate({ ...request, params: { ...params, filter: { search: 'sample' } } })).toBe(false);
  });

  it('validates project space requests, query scopes and individual selection', () => {
    const request = { jsonrpc: '2.0', id: 1, method: 'projectSpace.list' };
    const scanId = 'scan';
    const projectId = 'git:local-repo';
    const scope = { kind: 'projectSpace', projectId };

    expect(validate({ ...request, params: { scanId } })).toBe(true);
    expect(validate({ ...request, params: { scanId, path: '/local/repo' } })).toBe(false);
    const protection = { ...request, method: 'projectSpace.setProtection' };
    expect(validate({ ...protection, params: { scanId, projectId, enabled: true } })).toBe(true);
    expect(validate({ ...protection, params: { scanId, projectId: '', enabled: true } })).toBe(false);
    const query = { ...request, method: 'items.query', params: { scanId, scope } };
    expect(validate(query)).toBe(true);
    const selection = { ...request, method: 'selection.apply' };
    expect(validate({ ...selection, params: { scanId, scope, op: 'toggle', itemIds: ['one'] } })).toBe(true);
    expect(validate({ ...selection, params: { scanId, scope, op: 'selectAllVisible' } })).toBe(false);
    expect(validate({ ...selection, params: { scanId, scope, op: 'toggle', itemIds: ['one', 'two'] } })).toBe(false);
  });

  it('rejects unknown fields in handshake, query, and selection parameters', () => {
    const request = { jsonrpc: '2.0', id: 1 };
    const cases: Array<[string, Record<string, unknown>, Record<string, unknown>]> = [
      ['core.handshake', { protocolVersion: '1.0' }, { clientVerison: 'typo' }],
      ['items.query', { scanId: 'scan' }, { itemId: 'typo-should-be-ignored' }],
      ['items.query', { scanId: 'scan', scope: { kind: 'all' } }, { scope: { kind: 'all', extra: 1 } }],
      ['items.query', { scanId: 'scan', filter: { search: 'x' } }, { filter: { serach: 'typo' } }],
      ['selection.apply', { scanId: 'scan', op: 'toggle', itemIds: ['one'] }, { selectAll: true }],
    ];
    for (const [method, params, unknown] of cases) {
      expect(validate({ ...request, method, params }), `${method} baseline`).toBe(true);
      expect(
        validate({ ...request, method, params: { ...params, ...unknown } }),
        `${method} must reject ${JSON.stringify(unknown)}`
      ).toBe(false);
    }
  });

  it('validates all shared notification fixtures against rpc-v1.schema.json', () => {
    expect(fixtures.notifications.length).toBeGreaterThan(0);
    for (const note of fixtures.notifications) {
      const ok = validate(note);
      expect(ok, JSON.stringify(validate.errors)).toBe(true);
    }
  });

  it('validates all shared error response fixtures against rpc-v1.schema.json', () => {
    expect(fixtures.errors.length).toBeGreaterThan(0);
    for (const errResp of fixtures.errors) {
      const ok = validate(errResp);
      expect(ok, JSON.stringify(validate.errors)).toBe(true);
    }
  });

  it('validates settings.get response fixtures as responses and settingsDTO', () => {
    const validateDto = ajv.compile({ $ref: `${schema.$id}#/$defs/settingsDTO` });
    expect(fixtures.settingsResponses.length).toBeGreaterThan(0);
    for (const resp of fixtures.settingsResponses) {
      expect(validate(resp), JSON.stringify(validate.errors)).toBe(true);
      expect(validateDto(resp.result), JSON.stringify(validateDto.errors)).toBe(true);
    }
  });

  it('rejects invalid settings.set params', () => {
    const invalidParams: unknown[] = [
      undefined,
      {},
      { appearanceMode: 'sepia' },
      { themeId: 'halloween' },
      { seasonalPromptYear: 1999 },
      { seasonalPromptYear: 10000 },
      { seasonalPromptYear: 2026.5 },
      { seasonalPromptYear: null },
      { appearanceMode: 'dark', extra: true },
    ];
    for (const params of invalidParams) {
      const req: Record<string, unknown> = { jsonrpc: '2.0', id: 1, method: 'settings.set' };
      if (params !== undefined) req.params = params;
      expect(validate(req), JSON.stringify(params)).toBe(false);
    }
  });

  it('validates plugins.list, plugins.setEnabled, and plugins.reload requests', () => {
    const validRequests = [
      { jsonrpc: '2.0', id: 100, method: 'plugins.list' },
      { jsonrpc: '2.0', id: 101, method: 'plugins.list', params: {} },
      { jsonrpc: '2.0', id: 102, method: 'plugins.reload' },
      { jsonrpc: '2.0', id: 103, method: 'plugins.reload', params: {} },
      { jsonrpc: '2.0', id: 104, method: 'plugins.setEnabled', params: { id: 'acme-ai', enabled: false } },
      { jsonrpc: '2.0', id: 105, method: 'plugins.setEnabled', params: { id: 'acme-ai', enabled: true } },
    ];
    for (const req of validRequests) {
      expect(validate(req), `${req.method}: ${JSON.stringify(validate.errors)}`).toBe(true);
    }

    const invalidRequests = [
      { jsonrpc: '2.0', id: 110, method: 'plugins.list', params: { extra: true } },
      { jsonrpc: '2.0', id: 111, method: 'plugins.reload', params: { force: true } },
      { jsonrpc: '2.0', id: 112, method: 'plugins.setEnabled' },
      { jsonrpc: '2.0', id: 113, method: 'plugins.setEnabled', params: {} },
      { jsonrpc: '2.0', id: 114, method: 'plugins.setEnabled', params: { id: 'acme-ai' } },
      { jsonrpc: '2.0', id: 115, method: 'plugins.setEnabled', params: { enabled: true } },
      { jsonrpc: '2.0', id: 116, method: 'plugins.setEnabled', params: { id: '', enabled: true } },
      { jsonrpc: '2.0', id: 117, method: 'plugins.setEnabled', params: { id: 'acme-ai', enabled: 'yes' } },
      { jsonrpc: '2.0', id: 118, method: 'plugins.setEnabled', params: { id: 'acme-ai', enabled: true, extra: 1 } },
    ];
    for (const req of invalidRequests) {
      expect(validate(req), JSON.stringify(req)).toBe(false);
    }

    const validatePluginDto = ajv.compile({ $ref: `${schema.$id}#/$defs/installedPluginDTO` });
    const samplePlugin = {
      id: 'gamma-ai',
      kind: 'client',
      extendsClientId: undefined,
      version: '1.0.0',
      name: 'Gamma AI',
      author: 'acme-dev',
      homepage: 'https://example.com/gamma-ai',
      description: 'Gamma client plugin',
      enabled: true,
      status: 'active',
      trustTier: 'officialRegistry',
      tampered: false,
      ruleCount: 1,
      droppedRules: [
        {
          ruleId: 'gamma-bad',
          path: '{home}/../escape',
          reason: 'Invalid path',
          reasonMessage: { key: 'plugin.rule.dropped.invalidPath', params: { path: '{home}/../escape' } },
        },
      ],
      hasUninstall: true,
      uninstallActive: true,
      accentColor: '#5B6CFF',
      logoDataUrl: 'data:image/png;base64,AA==',
      logoLightDataUrl: 'data:image/png;base64,AA==',
      logoDarkDataUrl: 'data:image/png;base64,AA==',
      locales: {
        en: {
          name: 'Gamma AI',
          description: 'Gamma client plugin',
          protectedSummary: 'Protects credentials',
          rules: { 'gamma-cache': { displayName: 'Cache', explanation: 'Rebuildable cache' } },
          installEntries: { 'gamma-res': 'Residue' },
        },
      },
    };
    const serialized = JSON.parse(JSON.stringify(samplePlugin));
    expect(validatePluginDto(serialized), JSON.stringify(validatePluginDto.errors)).toBe(true);
  });

  it('keeps Rust host ALLOWED_METHODS in exact sync with rpc-v1.schema.json methods', () => {
    const schemaMethods: string[] = [...schema.$defs.method.enum].sort();
    const rustSource = fs.readFileSync(rustSidecarPath, 'utf8');
    const blockMatch = rustSource.match(/pub const ALLOWED_METHODS:\s*&\[&str\]\s*=\s*&\[([\s\S]*?)\];/);
    expect(blockMatch).not.toBeNull();
    const rustMethods = Array.from(blockMatch![1].matchAll(/"([^"]+)"/g), (m) => m[1]).sort();
    expect(rustMethods).toEqual(schemaMethods);
    expect(rustMethods).toContain('plugins.list');
    expect(rustMethods).toContain('plugins.setEnabled');
    expect(rustMethods).toContain('plugins.reload');
    expect(rustMethods).toContain('repoRoots.list');
    expect(rustMethods).toContain('repoRoots.validate');
    expect(rustMethods).toContain('repoRoots.add');
    expect(rustMethods).toContain('repoRoots.remove');
    expect(rustMethods).toContain('inventory.list');
    expect(rustMethods).toContain('inventory.resolvePath');
    expect(rustMethods).toContain('inventory.preview');
    expect(rustMethods).toContain('inventory.execute');
    expect(rustMethods).toContain('devCache.scan');
    expect(rustMethods).toContain('devCache.preview');
    expect(rustMethods).toContain('devCache.execute');
    expect(rustMethods).toContain('devCache.resolvePath');
  });

  it('keeps public Rust RPC dispatch and frontend method names aligned with the schema', () => {
    const schemaMethods: string[] = [...schema.$defs.method.enum].sort();
    const rpcSource = fs.readFileSync(rustRpcServerPath, 'utf8');
    const routeStart = rpcSource.indexOf('fn route(');
    expect(routeStart).toBeGreaterThanOrEqual(0);
    const bodyOpen = rpcSource.indexOf('{', routeStart);
    expect(bodyOpen).toBeGreaterThan(routeStart);
    let depth = 0;
    let routeEnd = -1;
    for (let i = bodyOpen; i < rpcSource.length; i += 1) {
      if (rpcSource[i] === '{') depth += 1;
      else if (rpcSource[i] === '}') {
        depth -= 1;
        if (depth === 0) {
          routeEnd = i + 1;
          break;
        }
      }
    }
    expect(routeEnd).toBeGreaterThan(bodyOpen);
    const route = rpcSource.slice(routeStart, routeEnd);
    const rustRpcMethods = Array.from(
      route.matchAll(/(?:if method ==\s*"([a-zA-Z]+\.[a-zA-Z]+)"|"([a-zA-Z]+\.[a-zA-Z]+)"\s*=>)/g),
      (m) => m[1] ?? m[2],
    );
    expect(rustRpcMethods.sort()).toEqual(schemaMethods);

    const frontend = fs.readFileSync(frontendClientPath, 'utf8');
    const frontendMethods = Array.from(
      frontend.matchAll(/(?:transport\.request|this\.requestForScan)(?:<[^>]+>)?\('([a-zA-Z]+\.[a-zA-Z]+)'/g),
      (m) => m[1],
    );
    expect(frontendMethods.length).toBeGreaterThan(0);
    expect(schemaMethods).toEqual(expect.arrayContaining(frontendMethods));
  });

  it('validates repoRoots.* requests and worktrees query/selection scopes', () => {
    const validRequests = [
      { jsonrpc: '2.0', id: 200, method: 'repoRoots.list' },
      { jsonrpc: '2.0', id: 201, method: 'repoRoots.list', params: {} },
      { jsonrpc: '2.0', id: 202, method: 'repoRoots.validate', params: { path: '/Users/demo/workspace' } },
      { jsonrpc: '2.0', id: 203, method: 'repoRoots.add', params: { path: '/Users/demo/workspace' } },
      { jsonrpc: '2.0', id: 204, method: 'repoRoots.add', params: { path: '/Users/demo/workspace', displayName: 'Workspace' } },
      { jsonrpc: '2.0', id: 205, method: 'repoRoots.remove', params: { id: '00000000-0000-0000-0000-000000000001' } },
      { jsonrpc: '2.0', id: 206, method: 'items.query', params: { scanId: 'scan-1', scope: { kind: 'worktrees' } } },
      {
        jsonrpc: '2.0',
        id: 207,
        method: 'selection.apply',
        params: { scanId: 'scan-1', op: 'clearVisible', scope: { kind: 'worktrees' } },
      },
    ];
    for (const req of validRequests) {
      expect(validate(req), `${req.method}: ${JSON.stringify(validate.errors)}`).toBe(true);
    }

    const invalidRequests = [
      { jsonrpc: '2.0', id: 210, method: 'repoRoots.list', params: { extra: 1 } },
      { jsonrpc: '2.0', id: 211, method: 'repoRoots.validate', params: {} },
      { jsonrpc: '2.0', id: 212, method: 'repoRoots.validate', params: { path: '' } },
      { jsonrpc: '2.0', id: 213, method: 'repoRoots.add', params: { path: '/tmp', extra: true } },
      { jsonrpc: '2.0', id: 214, method: 'repoRoots.remove', params: {} },
      { jsonrpc: '2.0', id: 215, method: 'repoRoots.remove', params: { id: 'abc', extra: true } },
    ];
    for (const req of invalidRequests) {
      expect(validate(req), JSON.stringify(req)).toBe(false);
    }
  });

  it('validates inventory.list and inventory.resolvePath requests and inventory-v1 response DTOs', () => {
    const validRequests = [
      { jsonrpc: '2.0', id: 300, method: 'inventory.list' },
      { jsonrpc: '2.0', id: 301, method: 'inventory.list', params: {} },
      { jsonrpc: '2.0', id: 302, method: 'inventory.resolvePath', params: { entryId: 'abc123' } },
    ];
    for (const req of validRequests) {
      expect(validate(req), `${req.method}: ${JSON.stringify(validate.errors)}`).toBe(true);
    }

    const invalidRequests = [
      { jsonrpc: '2.0', id: 310, method: 'inventory.list', params: { extra: true } },
      { jsonrpc: '2.0', id: 311, method: 'inventory.resolvePath' },
      { jsonrpc: '2.0', id: 312, method: 'inventory.resolvePath', params: {} },
      { jsonrpc: '2.0', id: 313, method: 'inventory.resolvePath', params: { entryId: '' } },
      { jsonrpc: '2.0', id: 314, method: 'inventory.resolvePath', params: { entryId: 'abc123', extra: 1 } },
    ];
    for (const req of invalidRequests) {
      expect(validate(req), JSON.stringify(req)).toBe(false);
    }

    const inventorySchema = JSON.parse(fs.readFileSync(inventorySchemaPath, 'utf8'));
    const validateInventory = ajv.compile(inventorySchema);

    const sampleSnapshot = {
      revision: 1,
      generatedAt: '2026-12-04T14:51:08Z',
      sources: [
        {
          sourceId: 'src-1',
          clientId: 'agents',
          kind: 'skillsRoot',
          path: '/Users/demo/.agents/skills',
          trust: 'builtIn',
          allowsCleanup: true,
          status: 'ok',
        },
      ],
      rejectedSources: [
        {
          clientId: 'codex',
          kind: 'skillsRoot',
          rawPath: '{home}/.codex/skills',
          reason: 'skillsRoot 路径不是目录：{home}/.codex/skills',
          reasonMessage: {
            key: 'inventory.source.rejected.notDirectory',
            params: { path: '{home}/.codex/skills' },
          },
        },
      ],
      skillEntities: [
        {
          entryId: 'ent-1',
          sourceId: 'src-1',
          clientId: 'agents',
          entityKey: { volumeId: 16777234, fileId: 123456, fileIdHigh: 0 },
          name: 'shared-skill',
          description: 'Shared test skill',
          version: '1.0.0',
          path: '/Users/demo/.agents/skills/shared-skill',
          sizeBytes: 128,
          reclaimableBytes: 128,
          sharedBytes: 0,
          fileCount: 1,
          modifiedAt: '2026-12-04T14:50:00Z',
          contentHash: 'deadbeef',
          trust: 'builtIn',
          allowsCleanup: true,
          managedByLock: false,
          mounts: [
            {
              entryId: 'mnt-1',
              sourceId: 'src-2',
              clientId: 'claude-code',
              name: 'shared-skill',
              path: '/Users/demo/.claude/skills/shared-skill',
              targetPath: '/Users/demo/.agents/skills/shared-skill',
              trust: 'builtIn',
              allowsCleanup: true,
              removable: false,
            },
          ],
          dependentMountCount: 1,
          depsMissing: [],
          depsUnknown: [],
          removable: false,
        },
      ],
      unlinkedMounts: [
        {
          entryId: 'unlinked-1',
          sourceId: 'src-2',
          clientId: 'claude-code',
          name: 'broken-link',
          path: '/Users/demo/.claude/skills/broken-link',
          targetPath: '/Users/demo/.claude/does-not-exist',
          kind: 'dangling',
          trust: 'builtIn',
          allowsCleanup: true,
          removable: true,
        },
      ],
      groups: [
        {
          groupId: 'grp-1',
          name: 'shared-skill',
          kind: 'sharedMounts',
          entityIds: ['ent-1'],
          keptEntityId: 'ent-1',
          removableEntityIds: [],
          switchedForDependents: false,
          reclaimableBytes: 0,
        },
      ],
      mcpServers: [
        {
          entryId: 'mcp-1',
          sourceId: 'src-mcp-1',
          clientId: 'claude-code',
          name: 'example',
          transport: 'stdio',
          command: 'npx',
          args: ['some-pkg'],
          envKeys: [],
          headerKeys: [],
          scope: 'user',
          configPath: '/Users/demo/.claude.json',
          status: 'unknown',
          commandOutsidePath: false,
        },
      ],
    };
    expect(validateInventory(sampleSnapshot), JSON.stringify(validateInventory.errors)).toBe(true);

    const missingOutsidePath = {
      ...sampleSnapshot,
      mcpServers: sampleSnapshot.mcpServers.map(({ commandOutsidePath: _omit, ...rest }) => rest),
    };
    expect(validateInventory(missingOutsidePath), JSON.stringify(validateInventory.errors)).toBe(false);
    expect(validateInventory({ path: '/Users/demo/.agents/skills/shared-skill' })).toBe(true);
    expect(validateInventory({ path: '' })).toBe(false);
  });

  it('validates inventory.preview and inventory.execute requests and inventory-cleanup-v1 response DTOs', () => {
    const valid = [
      { jsonrpc: '2.0', id: 320, method: 'inventory.preview', params: { entryIds: ['abc123'] } },
      { jsonrpc: '2.0', id: 321, method: 'inventory.execute', params: { token: 'tok-1' } },
    ];
    for (const request of valid) {
      expect(validate(request), `${request.method}: ${JSON.stringify(validate.errors)}`).toBe(true);
    }

    const invalid = [
      { jsonrpc: '2.0', id: 330, method: 'inventory.preview' }, // missing params
      { jsonrpc: '2.0', id: 331, method: 'inventory.preview', params: { entryIds: [] } }, // empty
      { jsonrpc: '2.0', id: 332, method: 'inventory.preview', params: { entryIds: ['a', 'a'] } }, // not unique
      { jsonrpc: '2.0', id: 333, method: 'inventory.preview', params: { entryIds: ['a'], keepRule: 'keepLatest' } }, // extra field
      { jsonrpc: '2.0', id: 334, method: 'inventory.execute', params: {} }, // missing token
      { jsonrpc: '2.0', id: 335, method: 'inventory.execute', params: { token: '' } }, // empty token
      { jsonrpc: '2.0', id: 336, method: 'inventory.execute', params: { token: 't', extra: 1 } }, // extra field
    ];
    for (const request of invalid) {
      expect(validate(request), JSON.stringify(request)).toBe(false);
    }

    const cleanupSchema = JSON.parse(fs.readFileSync(inventoryCleanupSchemaPath, 'utf8'));
    const validateCleanup = ajv.compile(cleanupSchema);

    expect(fixtures.inventoryCleanupResponses).toBeDefined();
    expect(validate(fixtures.inventoryCleanupResponses.preview), JSON.stringify(validate.errors)).toBe(true);
    expect(validate(fixtures.inventoryCleanupResponses.execute), JSON.stringify(validate.errors)).toBe(true);
    expect(
      validateCleanup({
        previewResponse: fixtures.inventoryCleanupResponses.preview.result,
        executeResponse: fixtures.inventoryCleanupResponses.execute.result,
      }),
      JSON.stringify(validateCleanup.errors),
    ).toBe(true);
  });

  it('validates devCache.scan, devCache.preview, devCache.execute, and devCache.resolvePath requests', () => {
    const valid = [
      { jsonrpc: '2.0', id: 400, method: 'devCache.scan' },
      { jsonrpc: '2.0', id: 401, method: 'devCache.scan', params: {} },
      { jsonrpc: '2.0', id: 402, method: 'devCache.scan', params: { forceRefresh: true } },
      { jsonrpc: '2.0', id: 403, method: 'devCache.scan', params: { forceRefresh: false } },
      { jsonrpc: '2.0', id: 404, method: 'devCache.preview', params: { snapshotID: 'snap-1', itemIDs: ['devcache:bun:cache'] } },
      { jsonrpc: '2.0', id: 405, method: 'devCache.execute', params: { snapshotID: 'snap-1', itemIDs: ['devcache:bun:cache'] } },
      { jsonrpc: '2.0', id: 406, method: 'devCache.resolvePath', params: { snapshotID: 'snap-1', itemID: 'devcache:bun:cache' } },
    ];
    for (const request of valid) {
      expect(validate(request), `${request.method}: ${JSON.stringify(validate.errors)}`).toBe(true);
    }

    const invalid = [
      { jsonrpc: '2.0', id: 410, method: 'devCache.scan', params: { forceRefresh: 'yes' } },
      { jsonrpc: '2.0', id: 411, method: 'devCache.scan', params: { extra: true } },
      { jsonrpc: '2.0', id: 412, method: 'devCache.preview' },
      { jsonrpc: '2.0', id: 413, method: 'devCache.preview', params: { snapshotID: 'snap-1', itemIDs: [] } },
      { jsonrpc: '2.0', id: 414, method: 'devCache.preview', params: { snapshotID: '', itemIDs: ['devcache:bun:cache'] } },
      { jsonrpc: '2.0', id: 415, method: 'devCache.preview', params: { snapshotID: 'snap-1', itemIDs: ['devcache:bun:cache'], extra: 1 } },
      { jsonrpc: '2.0', id: 416, method: 'devCache.execute' },
      { jsonrpc: '2.0', id: 417, method: 'devCache.execute', params: { snapshotID: 'snap-1', itemIDs: [] } },
      { jsonrpc: '2.0', id: 418, method: 'devCache.execute', params: { snapshotID: 'snap-1', itemIDs: ['devcache:bun:cache'], extra: 1 } },
      { jsonrpc: '2.0', id: 419, method: 'devCache.resolvePath' },
      { jsonrpc: '2.0', id: 420, method: 'devCache.resolvePath', params: { snapshotID: 'snap-1' } },
      { jsonrpc: '2.0', id: 421, method: 'devCache.resolvePath', params: { snapshotID: 'snap-1', itemID: '' } },
      { jsonrpc: '2.0', id: 422, method: 'devCache.resolvePath', params: { snapshotID: 'snap-1', itemID: 'devcache:bun:cache', extra: true } },
    ];
    for (const request of invalid) {
      expect(validate(request), JSON.stringify(request)).toBe(false);
    }
  });

  it('validates selection.apply selectSafeBuckets params', () => {
    const request = { jsonrpc: '2.0', id: 500, method: 'selection.apply' };
    expect(
      validate({
        ...request,
        params: {
          scanId: 'scan-1',
          op: 'selectSafeBuckets',
          scope: { kind: 'all' },
          categories: ['cache', 'logs'],
        },
      }),
      JSON.stringify(validate.errors)
    ).toBe(true);
    expect(
      validate({
        ...request,
        params: {
          scanId: 'scan-1',
          op: 'selectSafeBuckets',
          scope: { kind: 'all' },
          categories: [],
        },
      }),
      JSON.stringify(validate.errors)
    ).toBe(true);
    expect(
      validate({
        ...request,
        params: {
          scanId: 'scan-1',
          op: 'selectSafeBuckets',
          scope: { kind: 'all' },
        },
      })
    ).toBe(false);
    expect(
      validate({
        ...request,
        params: {
          scanId: 'scan-1',
          op: 'selectSafeBuckets',
          scope: { kind: 'all' },
          categories: ['invalidCategory'],
        },
      })
    ).toBe(false);
  });
});
