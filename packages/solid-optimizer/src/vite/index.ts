/**
 * `solid-optimizer/vite`: `@solidjs/vite-plugin` with the optimizer built in.
 *
 * It takes the same options as `@solidjs/vite-plugin`, plus `optimizer`, and
 * returns the official plugins with the optimizer wired in. It runs in one of
 * two modes.
 *
 * - Chunk mode keeps JSX through bundling. Each chunk is optimized as a whole
 *   and then lowered by Solid's JSX transform, so a component inlines into
 *   any other component in the same chunk. It applies to client builds that
 *   do not hydrate.
 * - Module mode optimizes each module before the official plugin lowers it.
 *   It applies everywhere else. A server build and its client build chunk
 *   differently, and hydration needs both to render the same tree, so
 *   hydrating builds only optimize within a module.
 */
import { access, readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import remapping from '@jridgewell/remapping';
import MagicString from 'magic-string';
import type * as SolidCompiler from '@solidjs/compiler';
import type { Options as SolidPluginOptions } from '@solidjs/vite-plugin';
import solidPlugin from '@solidjs/vite-plugin';
import type { Node, Program } from 'oxc-parser';
import type { Plugin, ResolvedConfig, Rollup } from 'vite';
import { createFilter, createIdResolver, minifySync, transformWithOxc } from 'vite';
import type { CompileOptions, CompileResult, ModuleConstants } from '../compile';
import { compile, readModuleConstants } from '../compile';
import { collectParents, forEachChild, isIntrinsicTag, parse } from '../ast';
import { analyzeScopes } from '../scope';
import { CONTEXT_SAFE_PRIMITIVES } from '../provider';
import type { ImportedConstants } from '../constants';
import { runtimeImportSources } from '../constants';
import type { Primitive } from '../value';
import { sharedGlobals } from './globals';
import type { Skip } from '../context';
import type { OptimizerReport } from './report';
import { formatReport } from './report';
import { exposeLocals, readExportedComponent, readReexport } from './inject';
import { nameNamespaceTags } from './namespace';
import { protectRefs, restoreRefs } from './refs';
import type { UsageIndex } from './usage';
import { buildUsageIndex } from './usage';
import {
  MARKER,
  MissingHelperError,
  addMarker,
  generatedImports,
  linkHelpers,
  readMarkers,
  repairJSXSequences,
} from './runtime';

type IdResolver = ReturnType<typeof createIdResolver>;

export interface OptimizerOptions extends Pick<
  CompileOptions,
  'fold' | 'inline' | 'alwaysInline' | 'contexts' | 'memos' | 'conditionals' | 'maxPasses'
> {
  /**
   * Where the optimizer runs.
   *
   * - `auto` uses chunk mode for client builds that do not hydrate, and module mode otherwise.
   * - `module` optimizes each module on its own.
   *
   * @default 'auto'
   */
  mode?: 'auto' | 'module';
  /**
   * Also optimize while serving, in module mode.
   *
   * @default false
   */
  dev?: boolean;
  /**
   * Report what the optimizer leaves alone in each build, and why: each
   * component call that stays a call, each provider that stays, and each
   * memo that stays. `true` prints the report. A function receives it
   * instead, once per build environment.
   *
   * @default false
   */
  report?: boolean | ((report: OptimizerReport) => void);
  /**
   * Packages whose components can be copied into the modules that use
   * them, like `['@kobalte/core']`. A package has to publish its JSX, as
   * most Solid libraries do through the `solid` export condition. A copy
   * lets the bundler drop the original, and the runtime code only it used,
   * even when the package lands in another chunk.
   *
   * @default []
   */
  packages?: readonly string[];
}

export type { OptimizerReport } from './report';

export interface Options extends Partial<SolidPluginOptions> {
  /** Set to `false` to use `@solidjs/vite-plugin` as it is. */
  optimizer?: OptimizerOptions | false;
}

type Compiler = typeof SolidCompiler;
type JSXOptions = SolidCompiler.TransformOptions;

const DEFAULT_MODULE_NAME = '@solidjs/web';

const JSX_MODULE = /\.[mc]?[jt]sx$/i;

/**
 * Helpers the JSX transform picks between for the same attribute. Inlining
 * can turn one form into the other: a style object that was a prop becomes a
 * literal, which the transform writes one property at a time. A module that
 * needs one keeps the other too.
 */
const RELATED_HELPERS: Readonly<Record<string, readonly string[]>> = {
  style: ['setStyleProperty'],
  setStyleProperty: ['style'],
};

function withRelated(helpers: readonly string[]): Set<string> {
  const result = new Set(helpers);
  for (const helper of helpers) {
    for (const related of RELATED_HELPERS[helper] ?? []) {
      result.add(related);
    }
  }
  return result;
}

const LAZY_PLACEHOLDER = /"__SOLID_LAZY_MODULE__:([^"]+)"/g;

/**
 * The common kinds of attribute: a class, any other attribute, events, and
 * children. Inlining a component turns a spread onto an element into
 * attributes like these, in a module that may not use their helpers itself.
 * A `ref` can come through a spread too, and a link with a dynamic attribute
 * claims its element. A rarer kind, like `style`, can still need a helper no
 * module imports. The chunk is then lowered without optimizing it.
 */
const ATTRIBUTE_SAMPLE = `const a = () => 0;
export const Sample = () => (
  <div class={a()} id={a()} onClick={a()} onScroll={a()}>
    {a()}
    <a href="/" title={a()} ref={a} />
  </div>
);`;

/** The references that are the name of a JSX tag. */
function findTags(references: readonly Node[], parents: ReturnType<typeof collectParents>): Node[] {
  const tags: Node[] = [];
  for (const reference of references) {
    const parent = parents.get(reference);
    if (
      (parent?.type === 'JSXOpeningElement' || parent?.type === 'JSXClosingElement') &&
      parent.name === reference
    ) {
      tags.push(reference);
    }
  }
  return tags;
}

function findSkipReason(
  skipped: readonly { name: string; reason: string }[],
  name: string,
): string | undefined {
  for (const entry of skipped) {
    if (entry.name === name) {
      return entry.reason;
    }
  }
  return undefined;
}

function hasSpreadAttribute(attributes: readonly { type: string }[]): boolean {
  for (const attribute of attributes) {
    if (attribute.type === 'JSXSpreadAttribute') {
      return true;
    }
  }
  return false;
}

/**
 * Whether the code spreads anything onto an intrinsic element, or onto
 * `<Dynamic>`, which becomes one once its `component` is known.
 */
function spreadsOntoElement(code: string, filename: string): boolean {
  if (!code.includes('...')) {
    return false;
  }
  let found = false;
  const visit = (node: Node): void => {
    if (found) {
      return;
    }
    if (
      node.type === 'JSXOpeningElement' &&
      node.name.type === 'JSXIdentifier' &&
      (isIntrinsicTag(node.name.name) || node.name.name === 'Dynamic') &&
      hasSpreadAttribute(node.attributes)
    ) {
      found = true;
      return;
    }
    forEachChild(node, visit);
  };
  visit(parse(filename, code));
  return found;
}

/** A chunk optimized and lowered one way, ready to be compared with another. */
interface ChunkCandidate {
  readonly optimized: CompileResult;
  readonly lowered: SolidCompiler.TransformResult;
  readonly linked: { code: string; map: string };
}

/**
 * How many bytes a chunk takes once minified and gzipped. Minifying drops
 * the runtime code nothing calls anymore, which is what the comparison is
 * for, so it counts even when the build does not minify.
 */
function shippedSize(candidate: ChunkCandidate, filename: string): number {
  const minified = minifySync(filename, candidate.linked.code, {
    module: true,
    compress: true,
    mangle: true,
  });
  return gzipSync(minified.code).length;
}

/** Whether a module, or the module of a copy's key, is in `node_modules`. */
function isPackageModule(id: string): boolean {
  return stripQuery(id).replaceAll('\\', '/').includes('/node_modules/');
}

function loadCompiler(): Compiler {
  // Use the compiler `@solidjs/vite-plugin` uses, so both lower JSX the same way.
  const require = createRequire(import.meta.url);
  const pluginRequire = createRequire(require.resolve('@solidjs/vite-plugin'));
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  return pluginRequire('@solidjs/compiler') as Compiler;
}

function stripQuery(id: string): string {
  return id.replace(/\?.*$/, '');
}

/**
 * The extensions `options.extensions` registers, and whether each holds
 * TypeScript, read the way `@solidjs/vite-plugin` reads them. A string
 * that contains `tsx` makes every registered extension TypeScript, as it does there.
 * `.tsrx` is left out: the official plugin compiles it on its own path, and
 * the parser here does not read it.
 */
function readExtensions(extensions: Options['extensions']): Map<string, boolean> {
  const list = extensions ?? [];
  let anyTSX = false;
  for (const extension of list) {
    if (typeof extension === 'string' && extension.includes('tsx')) {
      anyTSX = true;
    }
  }
  const registered = new Map<string, boolean>();
  for (const extension of list) {
    const [name, extensionOptions] =
      typeof extension === 'string' ? [extension, undefined] : extension;
    if (name === '.tsrx') {
      continue;
    }
    const typescript = anyTSX || extensionOptions?.typescript === true;
    registered.set(name, (registered.get(name) ?? false) || typescript);
  }
  return registered;
}

/** The extension of an id, with its leading dot, as the official plugin reads it. */
function readExtension(id: string): string {
  const file = stripQuery(id);
  const index = file.lastIndexOf('.');
  return index < 0 ? '' : file.slice(index);
}

/**
 * Chains the maps of each step into one, or `null` when the build writes no
 * source maps, since chaining the maps of a large chunk takes a while.
 */
function combineMaps(wanted: boolean, maps: (string | null | undefined)[]): string | null {
  const present: string[] = [];
  for (const map of maps) {
    if (typeof map === 'string') {
      present.push(map);
    }
  }
  if (!wanted || present.length === 0) {
    return null;
  }
  return remapping(present.reverse(), () => null).toString();
}

/**
 * The local name of each value a module imports, keyed by its source and
 * the name it is imported as: an export name, `default`, or `*`.
 */
function importedNames(program: Program): Map<string, string> {
  const names = new Map<string, string>();
  for (const statement of program.body) {
    if (statement.type !== 'ImportDeclaration' || statement.importKind === 'type') {
      continue;
    }
    for (const specifier of statement.specifiers) {
      let imported = '*';
      if (specifier.type === 'ImportDefaultSpecifier') {
        imported = 'default';
      } else if (specifier.type === 'ImportSpecifier') {
        imported =
          specifier.imported.type === 'Identifier'
            ? specifier.imported.name
            : specifier.imported.value;
      }
      const typeOnly = specifier.type === 'ImportSpecifier' && specifier.importKind === 'type';
      if (!typeOnly) {
        names.set(`${statement.source.value}\0${imported}`, specifier.local.name);
      }
    }
  }
  return names;
}

/**
 * A key for a module in the build environment of `context`. The server and
 * client builds transform the same module into different code.
 */
function environmentKey(context: { environment?: { name: string } }, id: string): string {
  return `${context.environment?.name ?? ''}\0${id}`;
}

function isClient(context: { environment?: { config: { consumer: string } } }): boolean {
  return context.environment?.config.consumer === 'client';
}

export default function solidOptimizer(options: Options = {}): Plugin[] {
  const { optimizer: optimizerOption, ...solidOptions } = options;
  const plugins = solidPlugin(solidOptions);
  if (optimizerOption === false) {
    return plugins;
  }
  const optimizer = optimizerOption ?? {};
  const moduleName = solidOptions.solid?.moduleName ?? DEFAULT_MODULE_NAME;
  const moduleSources = [...new Set(['solid-js', DEFAULT_MODULE_NAME, moduleName])];
  const builtIns = new Set(
    solidOptions.solid?.builtIns ?? [
      'For',
      'Show',
      'Switch',
      'Match',
      'Loading',
      'Reveal',
      'Portal',
      'Repeat',
      'Dynamic',
      'Errored',
    ],
  );
  const compileOptions: CompileOptions = {
    fold: optimizer.fold,
    inline: optimizer.inline,
    alwaysInline: optimizer.alwaysInline,
    contexts: optimizer.contexts,
    memos: optimizer.memos,
    conditionals: optimizer.conditionals,
    maxPasses: optimizer.maxPasses,
    builtIns: [...builtIns],
    moduleSources,
    report: optimizer.report !== undefined && optimizer.report !== false,
  };

  /** What the final compile of each chunk or module left alone, by environment. */
  const skips = new Map<string, Skip[]>();
  const addSkips = (
    context: { environment?: { name: string } },
    list?: readonly Skip[],
    module?: string,
  ): void => {
    // A package's own modules are compiled too, but what they leave alone
    // is not something the app can change. A call of a package's component
    // in the app is still reported, from the app's module.
    if (!list || (module !== undefined && isPackageModule(module))) {
      return;
    }
    const environment = context.environment?.name ?? 'client';
    const entries = skips.get(environment) ?? [];
    entries.push(...list);
    skips.set(environment, entries);
  };

  let config: ResolvedConfig | undefined;
  let idResolver: IdResolver | undefined;
  /** The `define` entries and `import.meta.env` values every environment shares. */
  let globals: Record<string, Primitive> = {};
  let compiler: Compiler | undefined;
  let filter: ((id: string) => boolean) | undefined;
  const getCompiler = (): Compiler => {
    compiler ??= loadCompiler();
    return compiler;
  };

  const isBuild = (): boolean => config?.command === 'build';
  /** Whether the output needs source maps: while serving, or when the build writes them. */
  const wantsMaps = (): boolean => !isBuild() || Boolean(config?.build.sourcemap);

  /**
   * The JSX options the official plugin passes for a posture, so the
   * lowering here matches it. Mirrors `getSolidOptions` in `@solidjs/vite-plugin`.
   */
  const jsxOptions = (isSsr: boolean): JSXOptions => {
    let posture: Pick<JSXOptions, 'generate' | 'hydratable'>;
    if (solidOptions.start && !solidOptions.ssr) {
      posture = { generate: isSsr ? 'ssr' : 'dom', hydratable: false };
    } else if (solidOptions.ssr) {
      posture = { generate: isSsr ? 'ssr' : 'dom', hydratable: true };
    } else {
      posture = { generate: 'dom', hydratable: false };
    }
    const dev = solidOptions.dev === true || (solidOptions.dev !== false && !isBuild());
    const names = dev || solidOptions.observe === true;
    const { sourceNames, ...rest } = solidOptions.solid ?? {};
    let resolvedNames: JSXOptions['sourceNames'] = false;
    if (typeof sourceNames === 'boolean') {
      resolvedNames = sourceNames;
    } else if (sourceNames !== undefined || names) {
      const components = sourceNames?.components ?? names;
      const bindings = sourceNames?.bindings ?? names;
      resolvedNames = components || bindings ? { components, bindings } : false;
    }
    return { ...posture, dev, sourceNames: resolvedNames, ...rest };
  };

  let sampleHelpers: string[] | undefined;
  /** The helpers the JSX transform uses for attributes in chunk mode. */
  const attributeHelpers = (): string[] => {
    sampleHelpers ??= generatedImports(
      getCompiler().transform(ATTRIBUTE_SAMPLE, { ...jsxOptions(false), filename: 'sample.jsx' })
        .code,
      'sample.jsx',
      moduleName,
    );
    return sampleHelpers;
  };

  /**
   * Whether client builds keep JSX until chunks are rendered.
   */
  const chunkMode = (): boolean => {
    if (!isBuild() || (optimizer.mode ?? 'auto') !== 'auto') {
      return false;
    }
    // A Babel pass or backend has to see the modules, which chunk mode skips.
    if (solidOptions.babel || solidOptions.compiler === 'babel') {
      return false;
    }
    const client = jsxOptions(false);
    return client.generate === 'dom' && client.hydratable !== true;
  };

  /** The extensions the official plugin lowers besides the JSX ones. */
  const extensions = readExtensions(solidOptions.extensions);

  /** Whether the official plugin lowers the module, so this plugin optimizes it. */
  const isJSXModule = (id: string): boolean => {
    filter ??= createFilter(solidOptions.include, solidOptions.exclude, {
      resolve: config?.root,
    });
    return filter(id) && (JSX_MODULE.test(stripQuery(id)) || extensions.has(readExtension(id)));
  };

  /**
   * The file name the parser reads a module's code under. The parser picks
   * its dialect from the extension, so a registered one borrows `.tsx` or
   * `.jsx`, like the official plugin does when it lowers the module.
   */
  const parserFilename = (id: string): string => {
    const file = stripQuery(id);
    const typescript = extensions.get(readExtension(id));
    if (typescript === undefined || JSX_MODULE.test(file)) {
      return file;
    }
    return `${file}${typescript ? '.tsx' : '.jsx'}`;
  };

  /** Modules that keep their JSX, which the bundler must parse as JSX. */
  const preserved = new Set<string>();

  /**
   * What each module imports and the constants it exports, by module id,
   * once read in full. A module whose constants needed a module with JSX
   * that could not be loaded, to avoid a cycle, is not kept, since another
   * transform may load it.
   *
   * A read in progress is never shared. It can wait for a module with JSX,
   * and a read that waited for it would wait for that module too, without
   * the cycle checks knowing. Two reads of modules that import each other
   * would also wait for each other.
   */
  const moduleConstants = new Map<string, ConstantsResult>();

  interface ConstantsResult {
    readonly constants: ModuleConstants | undefined;
    /** Whether a module with JSX was left out to avoid a cycle. */
    readonly partial: boolean;
  }

  /**
   * Whether `id` names a file in the project that does not exist. An alias can resolve a
   * Babel macro module, which a later plugin compiles away, to such a path. Loading it fails
   * the build even when the error is caught, and it has nothing to read, so it is left to the
   * bundler. A virtual module has an id that is not a project path, and is still loaded.
   */
  async function isMissingProjectFile(id: string): Promise<boolean> {
    const file = stripQuery(id);
    const root = config?.root ?? process.cwd();
    const relative = path.relative(root, file);
    const inProject =
      path.isAbsolute(file) && !relative.startsWith('..') && !path.isAbsolute(relative);
    return inProject && !(await fileExists(file));
  }

  /**
   * The module an import resolves to, when its constants can be read, and
   * whether it has JSX. Dependencies are skipped to keep the build fast.
   */
  async function resolveConstantModule(
    context: Rollup.PluginContext,
    specifier: string,
    importer: string,
  ): Promise<{ id: string; jsx: boolean } | undefined> {
    if (moduleSources.includes(specifier)) {
      return undefined;
    }
    const resolved = await context.resolve(specifier, importer);
    if (!resolved || resolved.external || resolved.id.includes('/node_modules/')) {
      return undefined;
    }
    if (await isMissingProjectFile(resolved.id)) {
      return undefined;
    }
    return { id: resolved.id, jsx: isJSXModule(resolved.id) };
  }

  /**
   * The code of a module with JSX to read constants from, as this plugin's
   * transform returns it. `transform` is the module whose transform waits for
   * it, which the cycle checks are about. `undefined` when that could wait
   * for itself.
   */
  async function loadJSXModule(
    context: Rollup.PluginContext,
    transform: string,
    target: string,
  ): Promise<string | undefined> {
    return chunkMode() && isClient(context)
      ? loadModule(context, transform, target)
      : loadRecorded(context, transform, target);
  }

  /**
   * The constants of the modules `code` imports, keyed by import specifier.
   *
   * Each module is read as the bundler loads it, after every plugin has
   * transformed it. A module with JSX is read from this plugin's own output
   * for it, unless its transform could be waiting for `transform`.
   */
  async function importedConstants(
    context: Rollup.PluginContext,
    imports: readonly string[],
    importer: string,
    visiting: ReadonlySet<string>,
    transform: string,
  ): Promise<{ constants: ImportedConstants; partial: boolean }> {
    let partial = false;
    async function readImport(
      specifier: string,
    ): Promise<readonly [string, Readonly<Record<string, Primitive>>] | undefined> {
      const target = await resolveConstantModule(context, specifier, importer);
      if (target === undefined || visiting.has(target.id)) {
        return undefined;
      }
      const result = await readConstants(context, target, visiting, transform);
      partial ||= result.partial;
      if (!result.constants || Object.keys(result.constants.exports).length === 0) {
        return undefined;
      }
      return [specifier, result.constants.exports] as const;
    }
    const reading = [];
    for (const specifier of imports) {
      reading.push(readImport(specifier));
    }
    const entries = await Promise.all(reading);
    const constants: Record<string, Readonly<Record<string, Primitive>>> = {};
    for (const entry of entries) {
      if (entry !== undefined) {
        constants[entry[0]] = entry[1];
      }
    }
    return { constants, partial };
  }

  async function readConstants(
    context: Rollup.PluginContext,
    target: { id: string; jsx: boolean },
    visiting: ReadonlySet<string>,
    transform: string,
  ): Promise<ConstantsResult> {
    const { id } = target;
    const known = moduleConstants.get(id);
    if (known) {
      return known;
    }
    const result = await (async (): Promise<ConstantsResult> => {
      let code: string | null | undefined;
      if (target.jsx) {
        code = await loadJSXModule(context, transform, id);
        if (code === undefined) {
          return { constants: undefined, partial: true };
        }
      } else {
        ({ code } = await context.load({ id }));
      }
      if (code === null) {
        return { constants: undefined, partial: false };
      }
      // Loaded code is JavaScript, whatever the module was written in, and keeps its JSX.
      const filename = `${stripQuery(id)}.${target.jsx ? 'jsx' : 'js'}`;
      try {
        const own = readModuleConstants(code, { filename, globalConstants: globals });
        if (own.imports.length === 0) {
          return { constants: own, partial: false };
        }
        const imported = await importedConstants(
          context,
          own.imports,
          id,
          new Set([...visiting, id]),
          transform,
        );
        return {
          constants: readModuleConstants(code, {
            filename,
            importedConstants: imported.constants,
            globalConstants: globals,
          }),
          partial: imported.partial,
        };
      } catch (error) {
        // A module the parser rejects fails its own transform, with a better error.
        if (error instanceof SyntaxError) {
          return { constants: undefined, partial: false };
        }
        throw error;
      }
    })();
    if (!result.partial) {
      moduleConstants.set(id, result);
    }
    return result;
  }

  /**
   * The compile options for a module, with the constants of its imports.
   */
  async function moduleOptions(
    context: Rollup.PluginContext,
    code: string,
    id: string,
  ): Promise<CompileOptions> {
    const filename = stripQuery(id);
    const parsedAs = parserFilename(id);
    // The dev server cannot give back the code of a loaded module.
    if (optimizer.fold === false || !isBuild()) {
      return { ...compileOptions, filename: parsedAs, sourceMap: wantsMaps() };
    }
    const { imports } = readModuleConstants(code, { filename: parsedAs });
    const imported = await importedConstants(context, imports, filename, new Set([filename]), id);
    return {
      ...compileOptions,
      filename: parsedAs,
      sourceMap: wantsMaps(),
      importedConstants: imported.constants,
      globalConstants: globals,
    };
  }

  async function resolveLazyModuleUrls(
    context: Rollup.TransformPluginContext,
    code: string,
    importer: string,
  ): Promise<string> {
    const root = config?.root ?? process.cwd();
    let result = code;
    for (const match of code.matchAll(LAZY_PLACEHOLDER)) {
      const specifier = match.at(1);
      if (specifier === undefined) {
        continue;
      }
      // oxlint-disable-next-line no-await-in-loop
      const resolved = await context.resolve(specifier, importer);
      if (resolved) {
        const queryIndex = resolved.id.indexOf('?');
        const file = queryIndex === -1 ? resolved.id : resolved.id.slice(0, queryIndex);
        const query = queryIndex === -1 ? '' : resolved.id.slice(queryIndex);
        const relative = path.relative(root, file).split(path.sep).join('/') + query;
        result = result.replace(match[0], JSON.stringify(relative));
      }
    }
    return result;
  }

  /** The modules each transform waits for, so two never wait for each other. */
  const waiting = new Map<string, Set<string>>();

  /** Whether the transform of `from` waits, directly or not, for `to`. */
  const waitsFor = (from: string, to: string): boolean => {
    const seen = new Set<string>();
    const stack = [from];
    for (let current = stack.pop(); current !== undefined; current = stack.pop()) {
      if (current === to) {
        return true;
      }
      if (!seen.has(current)) {
        seen.add(current);
        stack.push(...(waiting.get(current) ?? []));
      }
    }
    return false;
  };

  /**
   * The code of a module with JSX, as the bundler loads it. `undefined`
   * when that module's transform waits for the importer, which would then
   * wait for it in turn.
   */
  async function loadModule(
    context: Rollup.PluginContext,
    importer: string,
    target: string,
  ): Promise<string | undefined> {
    if (waitsFor(target, importer)) {
      return undefined;
    }
    const targets = waiting.get(importer) ?? new Set<string>();
    targets.add(target);
    waiting.set(importer, targets);
    try {
      const info = await context.load({ id: target });
      return info.code ?? undefined;
    } finally {
      targets.delete(target);
    }
  }

  /**
   * The code of each module with JSX as this plugin's module step returned
   * it, before Solid's JSX transform lowers it. In module mode, an importer
   * copies components from it.
   */
  const recorded = new Map<string, string>();

  /**
   * Whether components can be copied from a module: one of the app's, or
   * one of a package listed in `optimizer.packages`.
   */
  const isCopyable = (id: string): boolean => {
    const file = stripQuery(id).replaceAll('\\', '/');
    if (!file.includes('/node_modules/')) {
      return true;
    }
    for (const name of optimizer.packages ?? []) {
      if (file.includes(`/node_modules/${name}/`)) {
        return true;
      }
    }
    return false;
  };

  /** The modules each module imports, read from its file. */
  const localImports = new Map<string, Promise<string[]>>();

  /**
   * The code of a module as its file holds it. A module with no file, like
   * a virtual module a plugin generates, is loaded instead, unless it has
   * JSX: this plugin transforms such a module, so loading it could wait for
   * the transform that asks. Its imports are then not followed.
   */
  async function readModuleCode(
    context: Rollup.PluginContext,
    id: string,
  ): Promise<string | undefined> {
    try {
      return await readFile(stripQuery(id), 'utf8');
    } catch {
      if (isJSXModule(id) || (await isMissingProjectFile(id))) {
        return undefined;
      }
    }
    try {
      return (await context.load({ id })).code ?? undefined;
    } catch {
      return undefined;
    }
  }

  /**
   * The modules a module imports at runtime that a transform can wait for:
   * the app's, those of packages listed in `optimizer.packages`, and virtual
   * modules. A transform only waits for a module it copies from, and it only
   * copies from those, so a module of another package is never in a loop of
   * transforms that wait for each other. A virtual module can re-export the
   * app, so a listed package can import the app back through one, like a
   * docs framework that imports its theme's layout.
   *
   * Imports only used as types are left out, since TypeScript drops them,
   * and so are Solid's own modules and Node's built-ins. The imports come
   * from the file on disk, so they do not depend on the order modules are
   * transformed in. Modules without JSX count too, since reading their
   * constants can load a module with JSX.
   */
  async function findLocalImports(context: Rollup.PluginContext, id: string): Promise<string[]> {
    let pending = localImports.get(id);
    if (!pending) {
      pending = (async () => {
        const code = await readModuleCode(context, id);
        if (code === undefined) {
          return [];
        }
        let program: Program;
        try {
          // A loaded module is JavaScript, whatever its id says.
          program = parse(
            /\.[cm]?[jt]sx?$/.test(stripQuery(id)) ? stripQuery(id) : `${id}.js`,
            code,
          );
        } catch {
          return [];
        }
        const resolving = [];
        for (const source of runtimeImportSources(program)) {
          if (!moduleSources.includes(source) && !source.startsWith('node:')) {
            resolving.push(resolveForWalk(context, source, id));
          }
        }
        const resolved = await Promise.all(resolving);
        const local: string[] = [];
        for (const target of resolved) {
          if (target && !target.external && isCopyable(target.id)) {
            local.push(target.id);
          }
        }
        return local;
      })();
      localImports.set(id, pending);
    }
    return pending;
  }

  /**
   * Resolves an import of a file on disk, for the walks that read imports from files. The
   * import may never reach the bundler: a framework plugin can compile it away first, like
   * the server-only imports of a module whose server functions become client stubs. Other
   * plugins' `resolveId` hooks can act on every resolution they see, and TanStack Start's
   * import protection reports one of those imports as a violation. So aliases and files are
   * resolved without plugin hooks. Anything that is not a file path, like a virtual module or
   * a runtime built-in, goes through the plugins.
   */
  async function resolveForWalk(
    context: Rollup.PluginContext,
    source: string,
    importer: string,
  ): Promise<{ id: string; external: boolean | 'absolute' | 'relative' } | null> {
    const environment = (context as { environment?: Parameters<IdResolver>[0] }).environment;
    if (config && environment) {
      idResolver ??= createIdResolver(config);
      const id = await idResolver(environment, source, importer);
      // It returns a runtime built-in, like `cloudflare:workers`, as its own id. Only a file
      // path is a module to read. Anything else gets the plugins' answer, which marks a
      // built-in external.
      if (id !== undefined && path.isAbsolute(stripQuery(id))) {
        return { id, external: false };
      }
    }
    return context.resolve(source, importer);
  }

  /** Whether `from` imports `to`, directly or through other modules. */
  async function reaches(
    context: Rollup.PluginContext,
    from: string,
    to: string,
  ): Promise<boolean> {
    const seen = new Set<string>();
    let frontier = [from];
    while (frontier.length > 0) {
      if (frontier.includes(to)) {
        return true;
      }
      for (const id of frontier) {
        seen.add(id);
      }
      const reading = [];
      for (const id of frontier) {
        reading.push(findLocalImports(context, id));
      }
      // oxlint-disable-next-line no-await-in-loop
      const next = await Promise.all(reading);
      frontier = [];
      for (const id of new Set(next.flat())) {
        if (!seen.has(id)) {
          frontier.push(id);
        }
      }
    }
    return false;
  }

  /**
   * The code of a module with JSX before Solid's JSX transform, with its
   * types stripped. A module that imports the importer back is skipped, so
   * no two transforms wait for each other, and the server and client builds
   * skip the same ones.
   */
  async function loadRecorded(
    context: Rollup.PluginContext,
    importer: string,
    target: string,
  ): Promise<string | undefined> {
    if (await reaches(context, target, importer)) {
      return undefined;
    }
    await context.load({ id: target });
    const code = recorded.get(environmentKey(context, target));
    if (code === undefined) {
      return undefined;
    }
    const stripped = await transformWithOxc(code, parserFilename(target), {
      jsx: 'preserve',
      sourcemap: false,
    });
    return stripped.code;
  }

  /**
   * The scripts a virtual entry runs, like the server entry `start` mode
   * generates: the app's modules it imports. It has no file to read, and
   * the server and client builds have to see the same uses of each export.
   * `undefined` when the entry has not been loaded or imports none.
   */
  function virtualEntryScripts(context: Rollup.PluginContext, id: string): string[] | undefined {
    const info = context.getModuleInfo(id);
    if (!info || info.code === null) {
      return undefined;
    }
    const scripts: string[] = [];
    for (const imported of [...info.importedIds, ...info.dynamicallyImportedIds]) {
      // Packages and other virtual modules hold none of the app's components.
      if (!imported.startsWith('\0') && !imported.includes('/node_modules/')) {
        scripts.push(imported);
      }
    }
    return scripts.length > 0 ? scripts : undefined;
  }

  /**
   * The scripts an entry runs: the entry itself, or the module scripts of an
   * HTML entry. `undefined` when an HTML entry has an inline module script,
   * whose imports the usage index cannot read.
   */
  async function scriptEntries(
    context: Rollup.PluginContext,
    id: string,
  ): Promise<string[] | undefined> {
    if (/\.[mc]?[jt]sx?(?:\?|$)/.test(id)) {
      return [id];
    }
    let html: string;
    try {
      html = await readFile(stripQuery(id), 'utf8');
    } catch {
      return virtualEntryScripts(context, id);
    }
    const scripts: string[] = [];
    for (const [tag] of html.matchAll(/<script\b[^>]*>/gi)) {
      if (!/\btype\s*=\s*["']?module/i.test(tag)) {
        continue;
      }
      const src = /\bsrc\s*=\s*["']([^"']+)["']/i.exec(tag)?.[1];
      if (src === undefined) {
        return undefined;
      }
      // oxlint-disable-next-line no-await-in-loop
      const resolved = await context.resolve(src, id);
      if (!resolved || resolved.external) {
        return undefined;
      }
      scripts.push(resolved.id);
    }
    return scripts;
  }

  /** How the app uses each export, built once per environment and build. */
  const usageIndexes = new Map<string, Promise<UsageIndex>>();

  /**
   * How the app uses each export, read from the modules the entries reach.
   */
  async function usageIndex(context: Rollup.PluginContext): Promise<UsageIndex> {
    const key = environmentKey(context, '');
    let pending = usageIndexes.get(key);
    if (!pending) {
      pending = (async () => {
        const reading = [];
        for (const id of context.getModuleIds()) {
          if (context.getModuleInfo(id)?.isEntry === true) {
            reading.push(scriptEntries(context, id));
          }
        }
        const entries = await Promise.all(reading);
        // A script the index cannot read could use any export.
        const scriptIds: string[] = [];
        let known = true;
        for (const scripts of entries) {
          if (scripts === undefined) {
            known = false;
            break;
          }
          scriptIds.push(...scripts);
        }
        return buildUsageIndex(known ? scriptIds : [], {
          resolve: async (source, importer) => {
            const resolved = await resolveForWalk(context, source, importer);
            return !resolved || resolved.external || resolved.id.includes('/node_modules/')
              ? undefined
              : resolved.id;
          },
          read: async (id) => {
            try {
              return await readFile(stripQuery(id), 'utf8');
            } catch {
              return undefined;
            }
          },
        });
      })();
      usageIndexes.set(key, pending);
    }
    return pending;
  }

  /**
   * The text that imports a binding under `local`.
   */
  function importText(local: string, imported: string, source: string): string {
    const from = JSON.stringify(source);
    if (imported === '*') {
      return `import * as ${local} from ${from};`;
    }
    if (imported === 'default') {
      return `import ${local} from ${from};`;
    }
    return `import { ${imported} as ${local} } from ${from};`;
  }

  interface Copy {
    /** The module and export the copy comes from. */
    readonly key: string;
    /** Whether it comes from a package in `optimizer.packages`. */
    readonly fromPackage: boolean;
    readonly name: string;
    /** The tags in the importer that call it. */
    readonly tags: Node[];
    readonly text: string;
  }

  interface CopyState {
    /** Components that cannot be copied, or were left over before. */
    readonly excluded: Set<string>;
    /** The contexts the copies import, by module. */
    readonly contexts: Map<string, Set<string>>;
    /** Imports a binding into the importer, and gives its local name. */
    readonly importAs: (base: string, imported: string, from: string) => string;
    /** The code of a module with JSX to copy from, or `undefined` to skip it. */
    readonly load: (target: string) => Promise<string | undefined>;
    /** Where the copies that are not made are recorded, when the report is on. */
    readonly skips: Skip[] | undefined;
  }

  /** The listed packages already warned about, by environment. */
  const warnedPackages = new Set<string>();

  /**
   * Warns once when a listed package is external, like a server build that
   * leaves it to Node. Its components are not copied there, so a build that
   * copies them would hydrate different markup.
   */
  const warnExternalPackage = (context: Rollup.PluginContext, source: string): void => {
    let name: string | undefined;
    for (const item of optimizer.packages ?? []) {
      if (source === item || source.startsWith(`${item}/`)) {
        name = item;
        break;
      }
    }
    const key = environmentKey(context, name ?? '');
    if (name === undefined || warnedPackages.has(key)) {
      return;
    }
    warnedPackages.add(key);
    context.warn(
      `[solid-optimizer] ${name} is external in this build, so its components are not copied. Bundle it, like with \`ssr.noExternal\`, so every build copies the same components.`,
    );
  };

  /**
   * Reads the component `source` exports as `imported`, and imports what it
   * needs into the importer. `undefined` when it cannot be copied.
   */
  async function copyImported(
    context: Rollup.PluginContext,
    id: string,
    source: string,
    requested: string,
    state: CopyState,
  ): Promise<{ key: string; text: (name: string) => string } | undefined> {
    const skip = (reason: string): void => {
      state.skips?.push({ pass: 'inline', reason, name: `${requested} (${source})` });
    };
    // The export's name in the module that declares it, past any re-exports.
    let imported = requested;
    let resolved = await context.resolve(source, id);
    if (!resolved || resolved.external) {
      warnExternalPackage(context, source);
      skip('copy-external');
      return undefined;
    }
    if (!isCopyable(resolved.id)) {
      skip('copy-package');
      return undefined;
    }
    // A module that re-exports the component by name, like a library's
    // entry, leads to the module that declares it.
    for (let depth = 0; depth < 8 && isJSXModule(resolved.id); depth += 1) {
      // oxlint-disable-next-line no-await-in-loop
      const code = await state.load(resolved.id);
      const reexport =
        code === undefined ? undefined : readReexport(code, parserFilename(resolved.id), imported);
      if (!reexport) {
        break;
      }
      // oxlint-disable-next-line no-await-in-loop
      const next = await context.resolve(reexport.source, resolved.id);
      if (!next || next.external || !isCopyable(next.id)) {
        skip('copy-package');
        return undefined;
      }
      resolved = next;
      imported = reexport.imported;
    }
    if (resolved.id === id) {
      return undefined;
    }
    if (!isJSXModule(resolved.id)) {
      skip('copy-not-jsx');
      return undefined;
    }
    const key = `${resolved.id}\0${imported}`;
    if (state.excluded.has(key)) {
      return undefined;
    }
    const loaded = await state.load(resolved.id);
    if (loaded === undefined) {
      state.excluded.add(key);
      skip('copy-cycle');
      return undefined;
    }
    const component = readExportedComponent(
      loaded,
      parserFilename(resolved.id),
      imported,
      moduleSources,
    );
    if (!component) {
      state.excluded.add(key);
      skip('copy-shape');
      return undefined;
    }
    // Its copy would still call a component of that module, so the call
    // site gains nothing. Moving its template out of its module makes both
    // compress worse.
    if (component.wrapsLocal) {
      state.excluded.add(key);
      skip('copy-wrapper');
      return undefined;
    }
    // Each import of the module resolves from it, so the copy imports the same module.
    const targets = new Map<string, string>();
    for (const dependency of component.dependencies.values()) {
      if (dependency.kind === 'import' && !moduleSources.includes(dependency.source)) {
        // oxlint-disable-next-line no-await-in-loop
        const target = await context.resolve(dependency.source, resolved.id);
        if (!target) {
          state.excluded.add(key);
          skip('copy-external');
          return undefined;
        }
        if (!target.id.startsWith('\0')) {
          targets.set(dependency.source, target.external ? dependency.source : target.id);
          continue;
        }
        // A virtual module's id cannot be imported again, so the copy keeps
        // the specifier, when it means the same module from the importer.
        // oxlint-disable-next-line no-await-in-loop
        const fromImporter = await context.resolve(dependency.source, id);
        if (fromImporter?.id !== target.id) {
          state.excluded.add(key);
          skip('copy-virtual');
          return undefined;
        }
        targets.set(dependency.source, dependency.source);
      }
    }
    const rename = new Map<string, string>();
    for (const [local, dependency] of component.dependencies) {
      if (dependency.kind === 'import') {
        const from = targets.get(dependency.source) ?? dependency.source;
        rename.set(local, state.importAs(local, dependency.imported, from));
        continue;
      }
      rename.set(local, state.importAs(local, dependency.exported, resolved.id));
      if (dependency.context) {
        const known = state.contexts.get(resolved.id) ?? new Set<string>();
        known.add(dependency.exported);
        state.contexts.set(resolved.id, known);
      }
    }
    return { key, text: (name) => component.copy(name, rename) };
  }

  /**
   * Copies the components a module imports from other modules with JSX into
   * it, and inlines them there. A copy the inline pass cannot inline at
   * every call is left out, so a component is never in both places. Copies
   * can import components in turn, which a few more rounds take in.
   */
  async function inlineImports(
    context: Rollup.PluginContext,
    source: string,
    id: string,
    compileOptionsOfModule: CompileOptions,
    load: (target: string) => Promise<string | undefined>,
    copySkips?: Skip[],
  ): Promise<{ code: string; maps: string[]; skipped?: Skip[] } | undefined> {
    const filename = parserFilename(id);
    const maps: string[] = [];
    let skipped: Skip[] | undefined;
    const excluded = new Set<string>();
    const usage = await usageIndex(context);
    // The components copied here that leave their module, by module.
    const absorbed = new Map<string, Set<string>>();
    // How many modules use the original of a copy, this one included.
    const countUsers = (copy: Copy): number => {
      const [module = '', exported = ''] = copy.key.split('\0');
      return usage.users(module, exported, id, absorbed);
    };
    // The contexts the copies import, which the provider pass needs to know.
    const contexts = new Map<string, Set<string>>();
    let code = source;
    const copyNames = new Map<string, string>();
    for (let round = 0; round < 4; round += 1) {
      const program = parse(filename, code);
      const scopes = analyzeScopes(program);
      const parents = collectParents(program);
      const names = new Set(scopes.names);
      const fresh = (base: string): string => {
        let name = base;
        for (let index = 1; names.has(name); index += 1) {
          name = `${base}$${String(index)}`;
        }
        names.add(name);
        return name;
      };

      // The module's own imports, so a copy reuses one instead of adding another.
      // Two imports of one context would be two bindings to the provider pass.
      const existing = importedNames(program);
      // Imports added in this round, shared by every copy.
      const imports: string[] = [];
      const added = new Map<string, string>();
      const importAs = (base: string, imported: string, from: string): string => {
        const key = `${from}\0${imported}`;
        const known = existing.get(key) ?? added.get(key);
        if (known !== undefined) {
          return known;
        }
        const name = fresh(base);
        added.set(key, name);
        imports.push(importText(name, imported, from));
        return name;
      };

      // Each imported binding used as a JSX tag, and its copy.
      const copies: Copy[] = [];
      for (const statement of program.body) {
        if (
          statement.type !== 'ImportDeclaration' ||
          statement.importKind === 'type' ||
          moduleSources.includes(statement.source.value)
        ) {
          continue;
        }
        for (const specifier of statement.specifiers) {
          const binding = scopes.root.bindings.get(specifier.local.name);
          // Only tags are copied. The import stays for any other use.
          const tags = findTags(binding?.references ?? [], parents);
          if (
            specifier.type === 'ImportNamespaceSpecifier' ||
            binding?.imported === undefined ||
            tags.length === 0
          ) {
            continue;
          }
          // oxlint-disable-next-line no-await-in-loop
          const copy = await copyImported(context, id, statement.source.value, binding.imported, {
            excluded,
            contexts,
            importAs,
            load,
            skips: copySkips,
          });
          if (copy && copySkips) {
            // A copy the inline pass leaves behind is recorded under the reason it gave.
            copyNames.set(copy.key, `${binding.imported} (${statement.source.value})`);
          }
          if (copy) {
            const name = fresh(specifier.local.name);
            const fromPackage = isPackageModule(copy.key);
            copies.push({ key: copy.key, fromPackage, name, tags, text: copy.text(name) });
          }
        }
      }
      if (copies.length === 0) {
        break;
      }

      // Drop the copies the inline pass leaves behind, and try again without them.
      let result: CompileResult | undefined;
      let edit: MagicString | undefined;
      for (let attempt = 0; attempt < 4 && copies.length > 0; attempt += 1) {
        edit = new MagicString(code);
        for (const copy of copies) {
          for (const tag of copy.tags) {
            edit.overwrite(tag.start, tag.end, copy.name);
          }
          edit.append(`\n${copy.text}\n`);
        }
        edit.append(`\n${imports.join('\n')}\n`);
        const importedContexts: Record<string, string[]> = {};
        for (const [module, exported] of contexts) {
          importedContexts[module] = [...exported];
        }
        const sharedComponents: Record<string, number> = {};
        const alwaysInlineComponents: string[] = [];
        for (const copy of copies) {
          const users = countUsers(copy);
          if (users !== 1) {
            sharedComponents[copy.name] = users;
          }
          if (copy.fromPackage) {
            alwaysInlineComponents.push(copy.name);
          }
        }
        result = compile(edit.toString(), {
          ...compileOptionsOfModule,
          filename,
          sourceMap: wantsMaps(),
          importedContexts,
          // The original of a copy stays in its module for its other users.
          sharedComponents,
          // The estimate cannot see what a package's own modules use, so a
          // copy of its component never counts its declaration, or the
          // runtime code only it used, as removed. Listing the package asks
          // for its components to inline wherever they can be.
          alwaysInlineComponents,
        });
        const left = analyzeScopes(parse(filename, result.code)).root.bindings;
        const stuck = [];
        for (const copy of copies) {
          if (left.has(copy.name)) {
            stuck.push(copy);
          }
        }
        if (stuck.length === 0) {
          break;
        }
        for (const copy of stuck) {
          excluded.add(copy.key);
          copies.splice(copies.indexOf(copy), 1);
          const reason = findSkipReason(result.skipped ?? [], copy.name);
          copySkips?.push({
            pass: 'inline',
            reason: `copy-${reason ?? 'left'}`,
            name: copyNames.get(copy.key) ?? copy.name,
          });
        }
        result = undefined;
      }
      if (!result || !edit) {
        break;
      }
      // Their uses of other components move here with them. Count every copy's
      // users first, since moving one changes what the next one counts.
      const sole: Copy[] = [];
      for (const copy of copies) {
        if (countUsers(copy) === 1) {
          sole.push(copy);
        }
      }
      for (const copy of sole) {
        const [module = '', exported = ''] = copy.key.split('\0');
        absorbed.set(module, new Set([...(absorbed.get(module) ?? []), exported]));
      }
      if (wantsMaps()) {
        maps.push(
          edit.generateMap({ source: filename, hires: true, includeContent: true }).toString(),
        );
      }
      if (result.map) {
        maps.push(result.map.toString());
      }
      code = result.code;
      ({ skipped } = result);
    }
    return code === source ? undefined : { code, maps, skipped };
  }

  /**
   * Prepares a client module for chunk mode. It runs the passes the official
   * plugin runs before lowering JSX, and adds the helper marker instead of
   * lowering.
   */
  async function keepJSX(
    context: Rollup.TransformPluginContext,
    source: string,
    id: string,
  ): Promise<Rollup.TransformResult> {
    const filename = parserFilename(id);
    const solidCompiler = getCompiler();
    const maps: (string | null | undefined)[] = [];
    let code = source;

    // Fold and inline memos before bundling. A branch that folds away takes
    // its imports and `lazy()` chunks out of the module graph, which the
    // chunk step can no longer do. Inlining waits for the chunk, where the
    // components it can reach are known.
    const moduleCompileOptions = await moduleOptions(context, code, id);
    const local = compile(code, { ...moduleCompileOptions, inline: false });
    // `map` is `null` when nothing changed, and when the build writes no maps.
    code = local.code;
    if (local.map) {
      maps.push(local.map.toString());
    }
    // `<Ns.Member>` would keep a namespace object, which lowered code does not.
    const named = nameNamespaceTags(code, filename);
    if (named) {
      code = named.code;
      maps.push(named.map);
    }

    // Components imported from other modules inline here, so the bundler
    // drops them, and what only they used, before it splits the chunks.
    if (moduleCompileOptions.inline !== false) {
      const copySkips: Skip[] | undefined = compileOptions.report ? [] : undefined;
      const imported = await inlineImports(
        context,
        code,
        id,
        moduleCompileOptions,
        async (target) => loadModule(context, id, target),
        copySkips,
      );
      // The rest of the report comes from the chunk this module ends up in.
      addSkips(context, copySkips, id);
      if (imported) {
        code = imported.code;
        maps.push(...imported.maps);
      }
    }
    // An entry's exports are its public API, so it gets no extra names.
    const exposed = context.getModuleInfo(id)?.isEntry ? undefined : exposeLocals(code, filename);
    if (exposed) {
      code = exposed.code;
      maps.push(exposed.map);
    }

    const lazy = await solidCompiler.transformLazyAsync(code, { filename, sourceMap: wantsMaps() });
    code = lazy.code;
    maps.push(lazy.map);

    // The helpers the module's JSX needs, as written and with its own
    // components inlined. Inlining can turn a spread into attributes, which
    // need helpers the spread did not.
    const lowering = jsxOptions(false);
    const needed = new Set<string>();
    const inlined =
      moduleCompileOptions.inline === false
        ? undefined
        : compile(code, { ...moduleCompileOptions, sourceMap: false });
    for (const version of new Set([code, inlined?.code ?? code])) {
      // oxlint-disable-next-line no-await-in-loop
      const dryRun = await solidCompiler.transformAsync(version, { ...lowering, filename });
      for (const helper of generatedImports(dryRun.code, filename, moduleName)) {
        needed.add(helper);
      }
    }
    // A component inlined into another module of the chunk can turn its
    // spread into any attribute.
    if (moduleCompileOptions.inline !== false && spreadsOntoElement(code, filename)) {
      for (const helper of attributeHelpers()) {
        needed.add(helper);
      }
    }

    if (needed.size > 0) {
      const marked = addMarker(code, filename, {
        moduleName,
        helpers: withRelated([...needed]),
        moduleSources,
        // The passes also recognize these primitives, which a chunk renames
        // too. `render` takes a callback that statements can move into, and
        // `children` can be inlined like a memo.
        builtIns: new Set([
          ...builtIns,
          'createContext',
          'render',
          'children',
          ...CONTEXT_SAFE_PRIMITIVES,
        ]),
      });
      if (marked) {
        code = marked.code;
        maps.push(marked.map);
      }
    }

    // The bundler has to see that a `ref` writes its variable. See `refs.ts`.
    const protectedRefs = protectRefs(code, filename);
    if (protectedRefs) {
      code = protectedRefs.code;
      maps.push(protectedRefs.map);
    }

    code = await resolveLazyModuleUrls(context, code, stripQuery(id));
    preserved.add(id);
    return { code, map: combineMaps(wantsMaps(), maps) };
  }

  let main: Plugin | undefined;
  for (const plugin of plugins) {
    if (plugin.name === 'solid') {
      main = plugin;
      break;
    }
  }
  const originalTransform = main?.transform;
  const originalHandler =
    typeof originalTransform === 'function' ? originalTransform : originalTransform?.handler;
  if (main && originalHandler) {
    main.transform = async function transform(code, id, transformOptions) {
      if (chunkMode() && isClient(this) && isJSXModule(id)) {
        return keepJSX(this, code, id);
      }
      return originalHandler.call(this, code, id, transformOptions);
    };
  }

  const modulePlugin: Plugin = {
    name: 'solid-optimizer:module',
    enforce: 'pre',
    configResolved(resolved) {
      config = resolved;
      globals = sharedGlobals(resolved);
      // The resolver captures the config, so a new config needs a new one.
      idResolver = undefined;
    },
    buildStart() {
      moduleConstants.clear();
      localImports.clear();
      usageIndexes.clear();
      skips.delete(this.environment.name);
    },
    watchChange() {
      moduleConstants.clear();
      localImports.clear();
      usageIndexes.clear();
    },
    async transform(source, id) {
      if (!isBuild() && optimizer.dev !== true) {
        return null;
      }
      if ((chunkMode() && isClient(this)) || !isJSXModule(id)) {
        return null;
      }
      const filename = parserFilename(id);
      const sourceOptions = await moduleOptions(this, source, id);
      const result = compile(source, sourceOptions);
      let code = result.code;
      const maps: (string | null | undefined)[] = [result.map?.toString()];
      // Components imported from other modules inline here too. The server
      // and client builds read the same modules, so they inline the same ones.
      let { skipped } = result;
      if (isBuild() && sourceOptions.inline !== false) {
        const copySkips: Skip[] | undefined = compileOptions.report ? [] : undefined;
        const imported = await inlineImports(
          this,
          code,
          id,
          sourceOptions,
          async (target) => loadRecorded(this, id, target),
          copySkips,
        );
        addSkips(this, copySkips, id);
        if (imported) {
          code = imported.code;
          maps.push(...imported.maps);
          skipped = imported.skipped ?? skipped;
        }
        // Entries get the extra exports too. The server and client builds
        // have different entries, and both have to copy the same components.
        const exposed = exposeLocals(code, filename);
        if (exposed) {
          code = exposed.code;
          maps.push(exposed.map);
        }
      }
      addSkips(this, skipped, id);
      recorded.set(environmentKey(this, id), code);
      if (code === source) {
        return null;
      }
      return { code, map: combineMaps(wantsMaps(), maps) };
    },
  };

  const chunkPlugin: Plugin = {
    name: 'solid-optimizer:chunk',
    enforce: 'post',
    config(_, env) {
      if (env.command !== 'build') {
        return undefined;
      }
      // Kept JSX has to reach the bundler as JSX. Modules the official plugin
      // lowers have no JSX left, so this changes nothing for them.
      return {
        oxc: { jsx: 'preserve' },
        build: { rolldownOptions: { transform: { jsx: 'preserve' } } },
      };
    },
    renderChunk: {
      order: 'pre',
      handler(code, chunk) {
        if (!chunkMode() || !isClient(this) || !code.includes(MARKER)) {
          return null;
        }
        const filename = chunk.fileName;
        let repaired: { code: string; map: string } | undefined;
        let runtime: ReturnType<typeof readMarkers>;
        try {
          runtime = readMarkers(code, filename);
        } catch (error) {
          repaired = error instanceof SyntaxError ? repairJSXSequences(code, filename) : undefined;
          if (!repaired) {
            throw error;
          }
          runtime = readMarkers(repaired.code, filename);
        }
        if (!runtime) {
          return null;
        }
        const restored = restoreRefs(runtime.code, filename);
        const chunkCode = restored?.code ?? runtime.code;
        const lowerChunk = (source: string): SolidCompiler.TransformResult =>
          getCompiler().transform(source, {
            ...jsxOptions(false),
            // The compiler picks its parser by extension, and a chunk is a `.js` file with JSX.
            filename: `${filename}.jsx`,
            sourceMap: wantsMaps(),
          });
        const chunkOptions: CompileOptions = {
          ...compileOptions,
          filename,
          sourceMap: wantsMaps(),
          constantVars: true,
          builtInAliases: runtime.builtInAliases,
        };
        // Each module keeps the helpers its own JSX needs, and a merged tree
        // can need one none of them did. Such a candidate is left out.
        let missing: MissingHelperError | undefined;
        const lowerCandidate = (optimized: CompileResult): ChunkCandidate | undefined => {
          const lowered = lowerChunk(optimized.code);
          try {
            const linked = linkHelpers(lowered.code, filename, moduleName, runtime.helpers);
            return { optimized, lowered, linked };
          } catch (error) {
            if (!(error instanceof MissingHelperError)) {
              throw error;
            }
            missing ??= error;
            return undefined;
          }
        };
        let chosen = lowerCandidate(compile(chunkCode, chunkOptions));
        // The estimate weighs each component on its own. It cannot see the
        // runtime code that only leaves the chunk once every call that needs
        // it is inlined, like `<Dynamic>`, `merge()`, and `omit()` behind a
        // headless library's components. So the chunk is also built with
        // every component inlined that can be, and the smaller one is kept,
        // as minified and gzipped.
        if (compileOptions.alwaysInline !== true) {
          const always = compile(chunkCode, { ...chunkOptions, alwaysInline: true });
          const other = always.code === chosen?.optimized.code ? undefined : lowerCandidate(always);
          if (other && (!chosen || shippedSize(other, filename) < shippedSize(chosen, filename))) {
            chosen = other;
          }
        }
        let optimized: CompileResult | undefined;
        let linked: { code: string; map: string };
        let lowered: SolidCompiler.TransformResult;
        if (chosen) {
          ({ optimized, lowered, linked } = chosen);
          addSkips(this, optimized.skipped);
        } else {
          // Without the helper, the chunk is lowered as its modules were
          // written. Chunk mode never hydrates, so the chunks do not have to
          // match anything else.
          this.warn(`${missing?.message ?? ''} ${filename} is not optimized.`);
          addSkips(this, [{ pass: 'inline', reason: 'missing-helper', name: filename }]);
          lowered = lowerChunk(chunkCode);
          linked = linkHelpers(lowered.code, filename, moduleName, runtime.helpers);
        }
        return {
          code: linked.code,
          map: combineMaps(wantsMaps(), [
            repaired?.map,
            runtime.map,
            restored?.map,
            optimized?.map?.toString(),
            lowered.map,
            linked.map,
          ]),
        };
      },
    },
  };

  // Prints the report once every chunk is rendered.
  chunkPlugin.generateBundle = function generateBundle() {
    const { report } = optimizer;
    if (report === undefined || report === false) {
      return;
    }
    const environment = this.environment.name;
    const result: OptimizerReport = { environment, skips: skips.get(environment) ?? [] };
    if (typeof report === 'function') {
      report(result);
    } else {
      this.environment.logger.info(formatReport(result));
    }
  };

  // Runs after `vite:oxc` strips types, which reports the module as plain
  // JavaScript, and before the built-in plugins that parse it again.
  const moduleTypePlugin: Plugin = {
    name: 'solid-optimizer:module-type',
    transform(code, id) {
      if (!preserved.has(id)) {
        return null;
      }
      // `vite:oxc` prints JSX like Rolldown does, without the parentheses a
      // comma expression needs in a JSX expression container.
      const repaired = repairJSXSequences(code, parserFilename(id));
      return repaired
        ? { code: repaired.code, map: repaired.map, moduleType: 'jsx' }
        : { code, moduleType: 'jsx' };
    },
  };

  return [modulePlugin, ...plugins, moduleTypePlugin, chunkPlugin];
}

async function fileExists(file: string): Promise<boolean> {
  try {
    await access(file);
    return true;
  } catch {
    return false;
  }
}
