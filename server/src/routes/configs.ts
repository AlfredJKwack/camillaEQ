import { FastifyInstance } from 'fastify';
import { ConfigsLibrary, type PipelineConfig } from '../services/configsLibrary.js';
import { search, buildPreset, presetId } from '../services/autoeq.js';

export function registerConfigsRoutes(app: FastifyInstance): void {
  const configsLibrary = new ConfigsLibrary();

  // Search the AutoEQ catalogue. Index is cached; nothing bulk-downloads.
  app.get('/api/autoeq/search', async (request) => {
    const { q = '', limit } = request.query as { q?: string; limit?: string };
    const max = Math.min(Math.max(Number(limit) || 50, 1), 200);
    return await search(String(q), max);
  });

  // Add one AutoEQ device as a preset (fetches only that device's file).
  app.post('/api/autoeq/add', {
    schema: {
      body: {
        type: 'object',
        required: ['path', 'label'],
        properties: {
          path: { type: 'string' },
          label: { type: 'string' },
          source: { type: 'string' },
          rig: { type: 'string' },
        },
        additionalProperties: false,
      },
    },
  }, async (request) => {
    const { path, label, source = '', rig = '' } = request.body as {
      path: string; label: string; source?: string; rig?: string;
    };

    const entry = { path, label, source, rig };
    const preset = await buildPreset(entry);

    // Never clobber an existing preset: suffix the id until free, and keep the
    // display name unique too so two rows are never indistinguishable.
    const base = presetId(entry);
    const existing = await configsLibrary.listConfigs();
    const taken = new Set(existing.map((c) => c.id));
    const takenNames = new Set(existing.map((c) => c.configName.toLowerCase()));

    let id = base;
    let n = 2;
    while (taken.has(id)) {
      id = `${base}-${n}`;
      n += 1;
    }

    if (takenNames.has(preset.configName.toLowerCase())) {
      let m = 2;
      while (takenNames.has(`${preset.configName} (${m})`.toLowerCase())) m += 1;
      preset.configName = `${preset.configName} (${m})`;
    }

    await configsLibrary.saveConfig(id, preset);
    return { id, configName: preset.configName, filters: Object.keys(preset.filters ?? {}).length };
  });

  // List all configs
  app.get('/api/configs', async (request, reply) => {
    const configs = await configsLibrary.listConfigs();
    return configs;
  });

  // Export every user preset as one bundle.
  // Registered before /api/configs/:id so the static path wins.
  app.get('/api/configs/export', async () => {
    const list = await configsLibrary.listConfigs();
    const configs: Array<Record<string, unknown>> = [];

    for (const meta of list) {
      if (meta.readOnly) continue; // AutoEQ/bundled presets are not the user's
      try {
        const cfg = await configsLibrary.getConfig(meta.id);
        configs.push({ id: meta.id, ...cfg });
      } catch {
        // Unreadable preset: skip rather than fail the whole export
      }
    }

    return {
      format: 'camillaeq-presets',
      version: 1,
      exportedAt: new Date().toISOString(),
      configs,
    };
  });

  // Import a bundle. Existing ids are never overwritten: a free one is chosen.
  app.post('/api/configs/import', {
    schema: {
      body: {
        type: 'object',
        required: ['configs'],
        properties: {
          configs: { type: 'array', minItems: 1 },
        },
        additionalProperties: true,
      },
    },
  }, async (request) => {
    const { configs } = request.body as { configs: Array<Record<string, any>> };

    const existing = await configsLibrary.listConfigs();
    const takenIds = new Set(existing.map((c) => c.id));
    const takenNames = new Set(existing.map((c) => c.configName.toLowerCase()));

    let created = 0;
    let skipped = 0;
    const renamed: Array<{ from: string; to: string }> = [];

    for (const entry of configs) {
      const originalName = typeof entry?.configName === 'string' ? entry.configName.trim() : '';
      if (!originalName || !Array.isArray(entry?.filterArray)) {
        skipped += 1;
        continue;
      }

      // Derive a filesystem-safe id, then find one that is free.
      const base = String(entry.id ?? originalName)
        .toLowerCase()
        .trim()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '') || 'preset';

      let id = base;
      let n = 2;
      while (takenIds.has(id)) {
        id = `${base}-${n}`;
        n += 1;
      }

      // Keep the DISPLAY NAME unique too. Suffixing only the id left two rows
      // with the same visible name, which is indistinguishable in the list.
      let name = originalName;
      if (id !== base || takenNames.has(name.toLowerCase())) {
        let m = 2;
        while (takenNames.has(`${originalName} (${m})`.toLowerCase())) m += 1;
        name = `${originalName} (${m})`;
      }
      if (name !== originalName) renamed.push({ from: originalName, to: name });

      // Strip the transport-only id from what gets stored.
      const { id: _discard, ...payload } = entry;

      try {
        await configsLibrary.saveConfig(id, {
          ...(payload as any),
          configName: name,
        });
        takenIds.add(id);
        takenNames.add(name.toLowerCase());
        created += 1;
      } catch {
        skipped += 1;
      }
    }

    return { created, skipped, renamed };
  });

  // Get specific config by ID
  app.get('/api/configs/:id', async (request, reply) => {
    const { id } = request.params as { id: string };
    const config = await configsLibrary.getConfig(id);
    return config;
  });

  // Save config by ID
  app.put('/api/configs/:id', {
    schema: {
      body: {
        type: 'object',
        required: ['configName', 'filterArray'],
        properties: {
          configName: { type: 'string' },
          filterArray: { type: 'array' },
          accessKey: { type: 'string' },
          // Extended format fields
          title: { type: 'string' },
          description: { type: 'string' },
          filters: { type: 'object' },
          mixers: { type: 'object' },
          processors: { type: 'object' },
          pipeline: { type: 'array' },
        },
        additionalProperties: false,
      },
    },
  }, async (request, reply) => {
    const { id } = request.params as { id: string };
    await configsLibrary.saveConfig(id, request.body as PipelineConfig);
    return { success: true };
  });

  // Rename a config in place (file and id unchanged)
  app.patch('/api/configs/:id', {
    schema: {
      body: {
        type: 'object',
        required: ['configName'],
        properties: {
          configName: { type: 'string', minLength: 1 },
        },
        additionalProperties: false,
      },
    },
  }, async (request, reply) => {
    const { id } = request.params as { id: string };
    const { configName } = request.body as { configName: string };
    const existing = await configsLibrary.getConfig(id);
    await configsLibrary.saveConfig(id, { ...existing, configName: configName.trim() });
    return { success: true };
  });

  // Delete a config
  app.delete('/api/configs/:id', async (request, reply) => {
    const { id } = request.params as { id: string };
    await configsLibrary.deleteConfig(id);
    return { success: true };
  });
}
