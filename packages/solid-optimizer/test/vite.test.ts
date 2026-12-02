import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { Element } from 'happy-dom';
import { Browser, Window } from 'happy-dom';
import type { Plugin, Rollup } from 'vite';
import { build } from 'vite';
import { describe, expect, it } from 'vitest';
import type { OptimizerReport, Options } from '../src/vite';
import solid from '../src/vite';

const fixtures = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures');

async function bundle(
  fixture: string,
  options: Options = {},
  input?: { client?: string; server?: string },
  outputOptions: Rollup.OutputOptions = {},
  plugins: Plugin[] = [],
): Promise<Rollup.OutputChunk[]> {
  const result = await build({
    root: path.join(fixtures, fixture),
    configFile: false,
    logLevel: 'silent',
    plugins: [...plugins, solid(options)],
    build: {
      write: false,
      minify: false,
      modulePreload: false,
      ssr: input?.server ?? false,
      rolldownOptions: { ...(input?.client ? { input: input.client } : {}), output: outputOptions },
    },
  });
  const outputs = Array.isArray(result) ? result : [result];
  return outputs.flatMap((output) =>
    'output' in output
      ? output.output.filter((item): item is Rollup.OutputChunk => item.type === 'chunk')
      : [],
  );
}

/**
 * Runs a single-chunk app in a DOM and returns the mount point.
 */
async function run(chunks: Rollup.OutputChunk[]): Promise<{ app: Element; window: Window }> {
  expect(chunks).toHaveLength(1);
  const window = new Window();
  window.document.body.innerHTML = '<div id="app"></div>';
  // The runtime reads `import.meta` to resolve lazy modules, which a script cannot use.
  window.eval((chunks.at(0)?.code ?? '').replaceAll('import.meta', '({})'));
  await window.happyDOM.waitUntilComplete();
  const app = window.document.getElementById('app');
  if (!app) {
    throw new Error('no #app');
  }
  return { app, window };
}

const scratch = path.join(fixtures, '../../.scratch');

function hasRender(value: unknown): value is { render: () => string } {
  return (
    typeof value === 'object' &&
    value !== null &&
    'render' in value &&
    typeof value.render === 'function'
  );
}

/**
 * Builds a fixture to disk, serves it, and loads it in a browser.
 * Returns the `#app` markup once every script and lazy chunk has loaded.
 */
async function load(fixture: string, options: Options = {}): Promise<string> {
  const outDir = path.join(
    scratch,
    `${fixture}-${options.optimizer === false ? 'plain' : 'optimized'}`,
  );
  rmSync(outDir, { recursive: true, force: true });
  await build({
    root: path.join(fixtures, fixture),
    configFile: false,
    logLevel: 'silent',
    plugins: [solid(options)],
    build: { outDir, minify: false },
  });
  const server = createServer((request, response) => {
    const file = path.join(outDir, request.url === '/' ? 'index.html' : (request.url ?? ''));
    if (file.endsWith('.js')) {
      // happy-dom cannot compile the runtime's `import.meta.resolve`, which only lazy() fallbacks use.
      response.setHeader('content-type', 'text/javascript');
      response.end(readFileSync(file, 'utf8').replaceAll('import.meta', '({})'));
    } else {
      response.setHeader('content-type', 'text/html');
      response.end(readFileSync(file));
    }
  });
  await new Promise<void>((resolve) => {
    server.listen(0, resolve);
  });
  const address = server.address();
  if (address === null || typeof address === 'string') {
    throw new Error('no port');
  }
  const { port } = address;
  const browser = new Browser({
    settings: {
      enableJavaScriptEvaluation: true,
      suppressInsecureJavaScriptEnvironmentWarning: true,
    },
  });
  try {
    const page = browser.newPage();
    await page.goto(`http://localhost:${String(port)}/`);
    await page.waitUntilComplete();
    return page.mainFrame.document.getElementById('app')?.innerHTML ?? '';
  } finally {
    await browser.close();
    server.close();
  }
}

/** How many fixtures `hydrateFixture` has built. */
let hydrations = 0;

/**
 * Builds a fixture for the server and the client, renders it on the server,
 * hydrates the markup in a DOM, and clicks its first button.
 */
async function hydrateFixture(
  fixture: string,
  optimizer: Options['optimizer'],
  serverEntry: { input: string; plugins: Plugin[] } = {
    input: 'src/entry-server.tsx',
    plugins: [],
  },
): Promise<{ markup: string; hydrated: string; claimed: boolean; server: string }> {
  const text = (markup: string): string => markup.replaceAll(/<!--[^>]*-->/g, '');
  const options: Options = { ssr: true, optimizer };
  const server = (
    await bundle(fixture, options, { server: serverEntry.input }, {}, serverEntry.plugins)
  ).at(0);
  const client = await bundle(fixture, options, { client: 'src/entry-client.tsx' });
  // Each build gets its own file, since `import()` caches a module by its URL.
  hydrations += 1;
  const out = path.join(
    scratch,
    `${fixture}-${optimizer === false ? 'plain' : 'optimized'}-${String(hydrations)}`,
  );
  rmSync(out, { recursive: true, force: true });
  mkdirSync(out, { recursive: true });
  writeFileSync(path.join(out, 'server.mjs'), server?.code ?? '');
  const module: unknown = await import(pathToFileURL(path.join(out, 'server.mjs')).href);
  if (!hasRender(module)) {
    throw new Error('no render');
  }
  const markup = module.render();

  const window = new Window();
  window.document.body.innerHTML = `<div id="app">${markup}</div>`;
  const serverButton = window.document.querySelector('button');
  window.eval('window._$HY = { events: [], completed: new WeakSet(), r: {}, fe() {} };');
  // The runtime reads `import.meta` to resolve lazy modules, which a script cannot use.
  const script = client.map((chunk) => chunk.code).join('\n');
  window.eval(script.replaceAll('import.meta', '({})'));
  await window.happyDOM.waitUntilComplete();
  const button = window.document.querySelector('button');
  button?.click();
  await window.happyDOM.waitUntilComplete();
  return {
    markup,
    hydrated: text(window.document.getElementById('app')?.innerHTML ?? ''),
    // Hydration claims the server's nodes instead of rendering new ones.
    claimed: serverButton !== null && serverButton === button,
    server: server?.code ?? '',
  };
}

describe('solid-optimizer/vite', () => {
  it('merges a client app into one template', async () => {
    const chunks = await bundle('basic');
    const code = chunks.map((chunk) => chunk.code).join('\n');
    expect(code).not.toContain('__SOLID_OPTIMIZER_KEEP__');
    expect(code.match(/template\(`/g)).toHaveLength(1);
    expect(code).toContain('<main><h1 class=title>Hello</h1><button type=button>');
  });

  it('runs a single chunk whose lazy modules the bundler wraps', async () => {
    // Without code splitting, a module behind a dynamic import is wrapped in
    // an init function, and its marker with it.
    const chunks = await bundle('split', {}, undefined, { codeSplitting: false });
    const code = chunks.map((chunk) => chunk.code).join('\n');
    expect(code).toContain('__esmMin');
    expect(code).not.toContain('__SOLID_OPTIMIZER_KEEP__');
    const { app } = await run(chunks);
    expect(app.innerHTML.replaceAll(/<!--[^>]*-->/g, '')).toBe(
      '<main><section class="card"><h2>Home</h2><p>eager</p></section><section class="card"><h2>Lazy</h2><ul><li>a</li><li>b</li></ul></section></main>',
    );
  });

  it('drops lazy chunks that only a folded branch used', async () => {
    const optimized = await bundle('dead-lazy');
    const plain = await bundle('dead-lazy', { optimizer: false });
    // Folding before bundling removes the `lazy()` import from the module graph.
    expect(optimized).toHaveLength(1);
    expect(optimized.map((chunk) => chunk.code).join('\n')).not.toContain('admin tools');
    expect(plain).toHaveLength(2);
  });

  it('drops a signal that only a folded branch used', async () => {
    const optimized = await bundle('dead-signal');
    const plain = await bundle('dead-signal', { optimizer: false });
    // The fold pass marks `createSignal('admin mode')` as pure, so the bundler drops it.
    expect(optimized.map((chunk) => chunk.code).join('\n')).not.toContain('admin mode');
    expect(plain.map((chunk) => chunk.code).join('\n')).toContain('admin mode');
  });

  it('folds constants imported from other modules before bundling', async () => {
    for (const mode of ['auto', 'module'] as const) {
      // oxlint-disable-next-line no-await-in-loop
      const chunks = await bundle('imported-constants', { optimizer: { mode } });
      const code = chunks.map((chunk) => chunk.code).join('\n');
      // `ADMIN` is re-exported from another module, and its branch takes the lazy chunk with it.
      expect(chunks).toHaveLength(1);
      expect(code).not.toContain('admin tools');
      expect(code).toContain('<main class=dark><h1>Home');
    }
    expect(await bundle('imported-constants', { optimizer: false })).toHaveLength(2);
  });

  it('folds constants exported from a module with JSX', async () => {
    for (const mode of ['auto', 'module'] as const) {
      // oxlint-disable-next-line no-await-in-loop
      const chunks = await bundle('jsx-constants', { optimizer: { mode } });
      // `BETA` folds before bundling, so its branch takes the lazy chunk with it.
      expect(chunks).toHaveLength(1);
      expect(chunks.map((chunk) => chunk.code).join('\n')).not.toContain('beta tools');
    }
    expect(await bundle('jsx-constants', { optimizer: false })).toHaveLength(2);
  });

  it('reads constants of modules with JSX that import each other through other modules', async () => {
    // Each transform would wait for the other through a module without JSX.
    for (const mode of ['auto', 'module'] as const) {
      const text = (markup: string): string => markup.replaceAll(/<!--[^>]*-->/g, '');
      // oxlint-disable-next-line no-await-in-loop
      const optimized = text(await load('constant-cycle', { optimizer: { mode } }));
      expect(optimized).toBe('<main><p class="a">b off</p><p class="b">a on</p></main>');
    }
  });

  it('folds define entries before bundling, in module mode too', async () => {
    const define = { __DEBUG__: 'false' };
    for (const mode of ['auto', 'module'] as const) {
      // oxlint-disable-next-line no-await-in-loop
      const result = await build({
        root: path.join(fixtures, 'define-constants'),
        configFile: false,
        logLevel: 'silent',
        define,
        plugins: [solid({ optimizer: { mode } })],
        build: { write: false, minify: false, modulePreload: false },
      });
      const outputs = Array.isArray(result) ? result : [result];
      const chunks = outputs.flatMap((output) =>
        'output' in output ? output.output.filter((item) => item.type === 'chunk') : [],
      );
      // The branch folds away before bundling, and takes the lazy chunk with it.
      expect(chunks).toHaveLength(1);
      expect(chunks.map((chunk) => chunk.code).join('\n')).toContain('<h1>production');
    }
  });

  it('reads imported constants after other plugins transform them', async () => {
    // A plugin that rewrites the flag makes the value on disk wrong.
    const enableAdmin: Plugin = {
      name: 'enable-admin',
      transform: (code, id) =>
        id.endsWith('/flags.ts') ? code.replace('ADMIN = false', 'ADMIN = true') : null,
    };
    for (const mode of ['auto', 'module'] as const) {
      // oxlint-disable-next-line no-await-in-loop
      const chunks = await bundle('imported-constants', { optimizer: { mode } }, undefined, {}, [
        enableAdmin,
      ]);
      expect(chunks).toHaveLength(2);
      expect(chunks.map((chunk) => chunk.code).join('\n')).toContain('admin tools');
    }
  });

  it('optimizes modules with the extensions the official plugin registers', async () => {
    const extensions: Options['extensions'] = ['.view'];
    for (const mode of ['auto', 'module'] as const) {
      // oxlint-disable-next-line no-await-in-loop
      const chunks = await bundle('extensions', { extensions, optimizer: { mode } });
      const code = chunks.map((chunk) => chunk.code).join('\n');
      expect(code).not.toContain('debug');
      expect(code).not.toContain('loud');
      if (mode === 'auto') {
        // Chunk mode inlines `Title` into `App`'s template.
        expect(code.match(/template\(`/g)).toHaveLength(1);
      }
      // oxlint-disable-next-line no-await-in-loop
      const { app } = await run(chunks);
      expect(app.innerHTML.replaceAll(/<!--[^>]*-->/g, '')).toBe(
        '<main><h1 class="title">Hello</h1></main>',
      );
    }
  });

  it('parses a registered TypeScript extension as TypeScript', async () => {
    // The official plugin leaves the types of `.tview` in, and `vite:oxc`
    // only strips the standard extensions, so the bundler rejects the module
    // either way. The optimizer must not be the one that fails.
    const extensions: Options['extensions'] = [['.tview', { typescript: true }]];
    for (const optimizer of [false, { mode: 'auto' }, { mode: 'module' }] as const) {
      // oxlint-disable-next-line no-await-in-loop
      const error: unknown = await bundle('extensions-typescript', { extensions, optimizer }).then(
        () => undefined,
        (reason: unknown) => reason,
      );
      expect(String(error)).toContain('Title.tview');
      expect(String(error)).not.toContain('[solid-optimizer]');
    }
  });

  it('does not load a module imported only for its types', async () => {
    // `./config` imports a package that does not resolve. TypeScript drops the
    // import, so only loading it for its constants would bring it into the build.
    for (const mode of ['auto', 'module'] as const) {
      // oxlint-disable-next-line no-await-in-loop
      const chunks = await bundle('type-only-import', { optimizer: { mode } });
      expect(chunks.map((chunk) => chunk.code).join('\n')).toContain('Hello');
    }
  });

  it('builds when an import it reads for constants cannot be loaded', async () => {
    // Like a Babel macro: the import resolves to a file that does not exist, and a later
    // plugin compiles it away. Folding learns nothing from it, but must not fail the build.
    const macro: Plugin[] = [
      {
        name: 'resolve-macro',
        enforce: 'pre',
        resolveId: (id) =>
          id === 'macro:i18n' ? path.join(fixtures, 'unloadable-macro/src/i18n-macro.ts') : null,
      },
      {
        name: 'compile-macro',
        // Like the real macro plugin, it runs on every module, copies included.
        transform: (code, id) =>
          id.endsWith('.tsx')
            ? code
                .replace(/import \{ t \} from ["'][^"']*(?:macro:i18n|i18n-macro\.ts)["'];?/, '')
                .replaceAll(/\bt\((["'][^"']*["'])\)/g, '$1')
            : null,
      },
    ];
    for (const mode of ['auto', 'module'] as const) {
      // oxlint-disable-next-line no-await-in-loop
      const chunks = await bundle(
        'unloadable-macro',
        { optimizer: { mode } },
        undefined,
        {},
        macro,
      );
      expect(chunks.map((chunk) => chunk.code).join('\n')).toContain('Hello');
    }
  });

  it('does not resolve imports that another plugin compiles away before bundling', async () => {
    // Like a framework's server functions: `api.ts` loses its import of `./secret` in the
    // client build. A plugin that guards imports at resolution, as TanStack Start's import
    // protection does, must not see that import because the optimizer looked for cycles.
    const resolvedSecret: string[] = [];
    const plugins: Plugin[] = [
      {
        name: 'guard-secret',
        enforce: 'pre',
        resolveId(source, importer) {
          if (source === './secret') {
            resolvedSecret.push(importer ?? '');
          }
          return null;
        },
      },
      {
        name: 'client-stub',
        enforce: 'pre',
        transform: (_code, id) =>
          id.endsWith('/api.ts') ? 'export function loadGreeting() { return "Hello"; }\n' : null,
      },
    ];
    for (const mode of ['off', 'auto', 'module'] as const) {
      resolvedSecret.length = 0;
      // oxlint-disable-next-line no-await-in-loop
      const chunks = await bundle(
        'compiled-away-import',
        { optimizer: mode === 'off' ? false : { mode } },
        undefined,
        {},
        plugins,
      );
      expect(chunks.map((chunk) => chunk.code).join('\n')).not.toContain('server only');
      expect({ mode, resolvedSecret }).toEqual({ mode, resolvedSecret: [] });
    }
  });

  it('leaves a runtime built-in to the bundler when it looks for cycles', async () => {
    // Vite's resolver returns a built-in such as `cloudflare:workers` as its own id. Loading
    // it never settles, so the cycle check must not treat it as a module to read.
    const builtins: Plugin = {
      name: 'runtime-builtins',
      config: () => ({
        resolve: { builtins: ['runtime:env'] },
        build: { rolldownOptions: { external: ['runtime:env'] } },
        ssr: { external: ['runtime:env'] },
      }),
    };
    // A server build, where Vite returns built-ins as their own ids.
    for (const mode of ['auto', 'module'] as const) {
      // oxlint-disable-next-line no-await-in-loop
      const result = await Promise.race([
        bundle(
          'builtin-import',
          { ssr: true, optimizer: { mode } },
          { server: 'src/entry-server.tsx' },
          {},
          [builtins],
        ),
        new Promise<'timeout'>((resolve) => {
          setTimeout(() => {
            resolve('timeout');
          }, 10_000);
        }),
      ]);
      expect({ mode, timedOut: result === 'timeout' }).toEqual({ mode, timedOut: false });
    }
  });

  describe('a listed package that imports the app back through a virtual module', () => {
    // `theme-host` re-exports the app's `Layout` from a virtual module, like
    // a docs framework does with its theme, and `Layout` renders the
    // package's `Status`.
    const layout = path.join(fixtures, 'package-virtual-cycle/src/Layout.tsx');
    const virtualLayout: Plugin = {
      name: 'virtual-layout',
      resolveId(id) {
        return id === 'virtual:theme-layout' ? '\0virtual:theme-layout' : null;
      },
      load(id) {
        return id === '\0virtual:theme-layout'
          ? `export { Layout } from ${JSON.stringify(layout)};`
          : null;
      },
    };
    const buildFixture = async (client: string, skips: string[]): Promise<string> => {
      const chunks = await bundle(
        'package-virtual-cycle',
        {
          optimizer: {
            packages: ['theme-host'],
            mode: 'module',
            report: (report) => {
              skips.push(...report.skips.map((skip) => `${skip.reason} ${skip.name}`));
            },
          },
        },
        { client },
        {},
        [virtualLayout],
      );
      return chunks.map((chunk) => chunk.code).join('\n');
    };

    it('skips a copy whose module waits for the importer through it', async () => {
      // Copying `Status` into `NotFound` waits for the package's index. Reading
      // the index's constants follows its re-export to `Layout`, which waits
      // for `NotFound`. The walk now goes through the package and the virtual
      // module, so the copy is skipped instead of the build never finishing.
      const skips: string[] = [];
      expect(await buildFixture('src/main.tsx', skips)).toContain('404');
      expect(skips).toContain('copy-cycle Status (theme-host)');
    }, 30_000);

    it('copies an import of a virtual module with its specifier', async () => {
      // `Root` imports `Layout` from the virtual module. Its copy in `App`
      // cannot import the virtual module's id, which only the plugin knows.
      const skips: string[] = [];
      const code = await buildFixture('src/root.tsx', skips);
      expect(code).toContain('404');
      // `Root` is copied into `App`, importing `Layout` by its specifier.
      expect(
        skips.filter((skip) => skip.includes('Root') || skip.startsWith('copy-virtual')),
      ).toEqual([]);
    }, 30_000);
  });

  it('keeps comma expressions in JSX valid through bundling', async () => {
    // Rolldown and `vite:oxc` print a comma expression in a JSX expression
    // container without its parentheses. A fold that keeps a side effect makes one.
    const optimized = await run(
      await bundle('jsx-sequence', {}, undefined, { codeSplitting: false }),
    );
    const plain = await run(
      await bundle('jsx-sequence', { optimizer: false }, undefined, { codeSplitting: false }),
    );
    expect(optimized.app.innerHTML).toBe(plain.app.innerHTML);
    expect(optimized.app.textContent).toBe('on2');
  });

  it('builds a module with no code', async () => {
    const { app } = await run(
      await bundle('empty-module', {}, undefined, { codeSplitting: false }),
    );
    expect(app.innerHTML).toBe('<p>rendered</p>');
  });

  it('renders and updates like the unoptimized build', async () => {
    const optimized = await run(await bundle('basic'));
    const plain = await run(await bundle('basic', { optimizer: false }));
    // The optimized tree needs fewer insert markers, which are comments.
    const html = (app: Element): string => app.innerHTML.replaceAll('<!---->', '');
    expect(html(optimized.app)).toBe(html(plain.app));
    expect(html(optimized.app)).toBe(
      '<main><h1 class="title">Hello</h1><button type="button">Clicks: 1</button></main>',
    );

    for (const { app, window } of [optimized, plain]) {
      app.querySelector('button')?.click();
      // oxlint-disable-next-line no-await-in-loop
      await window.happyDOM.waitUntilComplete();
    }
    expect(html(optimized.app)).toBe(html(plain.app));
    expect(html(optimized.app)).toContain('Clicks: 2');
  });

  it('hydrates server HTML with components inlined from other modules', async () => {
    const optimized = await hydrateFixture('ssr-modules', undefined);
    const plain = await hydrateFixture('ssr-modules', false);
    expect(optimized.claimed).toBe(true);
    expect(plain.claimed).toBe(true);
    const keyless = (markup: string): string => markup.replaceAll(/ _hk="[^"]*"/g, '');
    expect(keyless(optimized.hydrated)).toBe(keyless(plain.hydrated));
    expect(keyless(optimized.hydrated)).toBe(
      '<main><h1 class="title">Hello</h1><button type="button"><span class="label">Clicks: 2</span></button><p class="dark">themed</p><i><b><i>even</i></b></i></main>',
    );
    // The server and client builds inline the same components. Only the
    // modules that import each other keep their calls: `Even` stays in its
    // module for `Odd`, so a copy in `App` would only add code.
    expect(optimized.markup.match(/_hk=/g)).toHaveLength(4);
    expect(plain.markup.match(/_hk=/g)).toHaveLength(8);
  });

  it('copies the same components when the server entry is a virtual module', async () => {
    // Like the entry `start` mode generates, which has no file to read.
    const id = '\0virtual:server-entry';
    const virtualEntry: Plugin = {
      name: 'virtual-server-entry',
      resolveId(source) {
        // Vite resolves a server entry against the root first.
        return source.endsWith('virtual:server-entry') ? id : undefined;
      },
      load(source) {
        return source === id
          ? `import * as entry from ${JSON.stringify(path.join(fixtures, 'ssr-modules/src/entry-server.tsx'))};\nexport const render = entry.render;`
          : undefined;
      },
    };
    const fromFile = await hydrateFixture('ssr-modules', undefined);
    const fromVirtual = await hydrateFixture('ssr-modules', undefined, {
      input: 'virtual:server-entry',
      plugins: [virtualEntry],
    });
    expect(fromVirtual.claimed).toBe(true);
    expect(fromVirtual.markup).toBe(fromFile.markup);
    expect(fromVirtual.hydrated).toBe(fromFile.hydrated);
  });

  it('hydrates server HTML with components copied from a listed package', async () => {
    const keyless = (markup: string): string => markup.replaceAll(/ _hk="[^"]*"/g, '');
    const optimized = await hydrateFixture('ssr-package', { packages: ['headless-ui'] });
    const unlisted = await hydrateFixture('ssr-package', undefined);
    const plain = await hydrateFixture('ssr-package', false);
    for (const result of [optimized, unlisted, plain]) {
      expect(result.claimed).toBe(true);
      expect(keyless(result.hydrated)).toBe(keyless(plain.hydrated));
    }
    expect(keyless(plain.hydrated)).toContain('Add 2');
    // The server and client builds copy both buttons and `Polymorphic` the
    // same way, so `<main>` is one template with one hydration key.
    expect(optimized.markup.match(/_hk=/g)).toHaveLength(1);
    expect(unlisted.markup.match(/_hk=/g)?.length).toBeGreaterThan(1);
  });

  it('reports what the app leaves alone, not what a package does', async () => {
    const readReport = async (packages: string[]): Promise<string[]> => {
      const skips: string[] = [];
      await bundle(
        'ssr-package',
        {
          ssr: true,
          optimizer: {
            packages,
            mode: 'module',
            report: (report) => {
              skips.push(...report.skips.map((skip) => `${skip.reason} ${skip.name}`));
            },
          },
        },
        { client: 'src/entry-client.tsx' },
      );
      return skips;
    };
    // The package's own modules call `Polymorphic`, which the app cannot change.
    expect((await readReport([])).filter((skip) => skip.includes('Polymorphic'))).toEqual([]);
    // The app's calls of the package's component are still reported.
    expect(await readReport([])).toContain('copy-package Button (headless-ui)');
    expect(await readReport(['headless-ui'])).not.toContain('copy-package Button (headless-ui)');
  });

  it('copies components from a listed package into a chunk that does not hold it', async () => {
    const options: Options = { optimizer: { packages: ['headless-ui'] } };
    const vendor: Rollup.OutputOptions = {
      codeSplitting: { groups: [{ name: 'vendor', test: /node_modules/ }] },
    };
    const chunks = await bundle('ssr-package', options, { client: 'src/entry-client.tsx' }, vendor);
    // The entry only keeps the call `hydrate` makes.
    const app = chunks.find((chunk) => chunk.isEntry);
    expect(app?.code.match(/createComponent\(\w+/g)).toEqual(['createComponent(App']);
    // Nothing calls the originals anymore, so the bundler drops them.
    const code = chunks.map((chunk) => chunk.code).join('\n');
    expect(code).not.toContain('ButtonRoot');
    expect(code).not.toContain('Polymorphic');
  });

  it('hydrates server HTML when both builds optimize each module', async () => {
    const results: { markup: string; hydrated: string; claimed: boolean }[] = [];
    for (const optimizer of [undefined, false] as const) {
      // oxlint-disable-next-line no-await-in-loop
      results.push(await hydrateFixture('ssr', optimizer));
    }
    const optimized = results.at(0);
    const plain = results.at(1);
    if (!optimized || !plain) {
      throw new Error('missing result');
    }
    expect(optimized.claimed).toBe(true);
    expect(plain.claimed).toBe(true);
    expect(optimized.hydrated).toBe(
      '<main _hk="0"><h1 class="title">Hello</h1><button type="button">Clicks: 2</button><p class="dark">themed</p></main>',
    );
    expect(optimized.hydrated.replaceAll(/ _hk="\d+"/g, '')).toBe(
      plain.hydrated.replaceAll(/ _hk="\d+"/g, ''),
    );
    // The merged tree needs one hydration key instead of one per component.
    // The context provider is removed on both sides, with its root owner.
    expect(optimized.markup.match(/_hk=/g)).toHaveLength(1);
    expect(plain.markup.match(/_hk=/g)).toHaveLength(4);
  });

  it('inlines components from other modules before splitting chunks', async () => {
    const optimized = (await bundle('cross-module')).map((chunk) => chunk.code).join('\n');
    const plain = (await bundle('cross-module', { optimizer: false }))
      .map((chunk) => chunk.code)
      .join('\n');
    // The entry and the lazy page both inline `Badge`, so its spread goes too.
    expect(optimized).not.toContain('createComponent(Badge');
    expect(optimized).not.toMatch(/function spread\(/);
    expect(plain).toMatch(/function spread\(/);

    const text = (markup: string): string => markup.replaceAll(/<!--[^>]*-->/g, '');
    expect(text(await load('cross-module'))).toBe(
      text(await load('cross-module', { optimizer: false })),
    );
  });

  it('reports what stays as written, in chunk mode and module mode', async () => {
    for (const mode of ['auto', 'module'] as const) {
      const reports: OptimizerReport[] = [];
      // oxlint-disable-next-line no-await-in-loop
      await bundle('cross-module', {
        optimizer: {
          mode,
          report: (report) => {
            reports.push(report);
          },
        },
      });
      // `Badge` is copied into both modules, so only the lazy page stays a call.
      expect(reports).toEqual([
        { environment: 'client', skips: [{ pass: 'inline', reason: 'lazy', name: 'Page' }] },
      ]);
    }
  });

  it('copies a component into the only module that renders it, read from the HTML entry', async () => {
    // Module mode has no chunk step, so only a copy made before bundling inlines it.
    const optimized = (await bundle('sole-user', { optimizer: { mode: 'module' } }))
      .map((chunk) => chunk.code)
      .join('\n');
    expect(optimized).not.toContain('createComponent(Panel');
    expect(optimized).not.toMatch(/function Panel\(/);
    const text = (markup: string): string => markup.replaceAll(/<!--[^>]*-->/g, '');
    expect(text(await load('sole-user', { optimizer: { mode: 'module' } }))).toBe(
      text(await load('sole-user', { optimizer: false })),
    );
  });

  it('builds components in modules that import each other', async () => {
    const text = (markup: string): string => markup.replaceAll(/<!--[^>]*-->/g, '');
    const optimized = text(await load('cycle'));
    expect(optimized).toBe(text(await load('cycle', { optimizer: false })));
    expect(optimized).toBe(
      '<div class="a"><div class="b"><div class="a"><div class="b">end</div></div></div></div>',
    );
  });

  it('optimizes a chunk where an inlined spread becomes attributes no module used', async () => {
    // The modules import each other, so `Box` is not copied. The chunk inlines
    // it, and its spread becomes `class`, which neither module uses itself.
    const warnings: string[] = [];
    const chunks = await bundle('spread-helpers', {}, undefined, {}, [
      {
        name: 'collect-warnings',
        configResolved(config) {
          const { logger } = config;
          const warn = logger.warn.bind(logger);
          logger.warn = (message, options) => {
            warnings.push(message);
            warn(message, options);
          };
        },
      },
    ]);
    const code = chunks.map((chunk) => chunk.code).join('\n');
    expect(warnings.filter((message) => message.includes('is not optimized'))).toEqual([]);
    expect(code).not.toContain('createComponent(Box');
    const text = (markup: string): string => markup.replaceAll(/<!--[^>]*-->/g, '');
    expect(text(await load('spread-helpers'))).toBe(
      text(await load('spread-helpers', { optimizer: false })),
    );
  }, 30_000);

  it('optimizes a chunk where a spread onto Dynamic becomes a link', async () => {
    // The modules import each other, so nothing is copied. The chunk inlines
    // `Link` and `Polymorphic`, and `<Dynamic>` becomes an `<a>` with a ref
    // and a dynamic attribute, whose helpers no module uses itself.
    const warnings: string[] = [];
    const chunks = await bundle('polymorphic', {}, undefined, {}, [
      {
        name: 'collect-warnings',
        configResolved(config) {
          const { logger } = config;
          const warn = logger.warn.bind(logger);
          logger.warn = (message, options) => {
            warnings.push(message);
            warn(message, options);
          };
        },
      },
    ]);
    const code = chunks.map((chunk) => chunk.code).join('\n');
    expect(warnings.filter((message) => message.includes('is not optimized'))).toEqual([]);
    expect(code).not.toContain('Polymorphic');
    expect(code).not.toContain('LinkRoot');
    const text = (markup: string): string => markup.replaceAll(/<!--[^>]*-->/g, '');
    expect(text(await load('polymorphic'))).toBe(
      text(await load('polymorphic', { optimizer: false })),
    );
  }, 30_000);

  it('keeps the smaller of a chunk with every component inlined and one the estimate picks', async () => {
    // The estimate keeps each `ButtonRoot` a call, since its copy repeats
    // three memos. Inlining all three leaves no `<Dynamic>`, `merge()`, or
    // `omit()` in the chunk, which makes it smaller.
    const skips: string[] = [];
    const chunks = await bundle('headless-many', {
      optimizer: {
        report: (report) => {
          skips.push(...report.skips.map((skip) => `${skip.reason} ${skip.name}`));
        },
      },
    });
    const code = chunks.map((chunk) => chunk.code).join('\n');
    expect(code).not.toContain('Polymorphic');
    expect(code).not.toContain('ButtonRoot');
    expect(skips.filter((skip) => skip.startsWith('size'))).toEqual([]);
    // An inlined attribute can move into the template, which changes the
    // order attributes are set in, but not what each element has.
    const text = (markup: string): string =>
      markup
        .replaceAll(/<!--[^>]*-->/g, '')
        .replaceAll(/<([a-z]+)((?: [a-z-]+="[^"]*")+)>/g, (_, tag: string, attributes: string) => {
          const sorted = attributes
            .trim()
            .split(/ (?=[a-z-]+=)/)
            .sort()
            .join(' ');
          return `<${tag} ${sorted}>`;
        });
    expect(text(await load('headless-many'))).toBe(
      text(await load('headless-many', { optimizer: false })),
    );

    // Copies of a component with statements, used many times, are larger.
    const wrappers = await bundle('repeated-wrapper');
    expect(wrappers.map((chunk) => chunk.code).join('\n')).toContain('createComponent(Field');
  }, 30_000);

  it('runs code-split chunks that share the runtime', async () => {
    const text = (markup: string): string => markup.replaceAll(/<!--[^>]*-->/g, '');
    const optimized = text(await load('split'));
    const plain = text(await load('split', { optimizer: false }));
    expect(optimized).toBe(plain);
    expect(optimized).toBe(
      '<main><section class="card"><h2>Home</h2><p>eager</p></section><section class="card"><h2>Lazy</h2><ul><li>a</li><li>b</li></ul></section></main>',
    );
  });
});
