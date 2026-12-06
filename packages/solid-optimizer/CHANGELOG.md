# solid-optimizer

## 1.1.2

### Patch Changes

- a5054cd: The website moved to https://solid-optimizer.pages.dev. The README now links to it. Links to https://solid-optimizer.vercel.app redirect there.

## 1.1.1

### Patch Changes

- 5927683: Inline a component that returns a fragment as its children when the call sits among an element's children, since Solid's JSX transform rejects a fragment there. A fragment that starts or ends with text keeps its call (`fragment-text`), since its text would join the text around the call.
- 71bb63f: Skip an import that resolves to a missing file in the project, like a Babel macro module a later plugin compiles away, instead of failing the build with `UNLOADABLE_DEPENDENCY`.
- d1addfa: Wait a pass before copying a call that holds a callback or return another copy moved statements into, instead of failing with `cannot split a chunk that has already been edited` or writing statements into a JSX child.
- 155722a: Read a member tag's name from the original code in the skip report, instead of failing on text the pass already edited.
- 5cdc349: Resolve the imports read from files on disk, for the cycle check and the usage index, without other plugins' `resolveId` hooks where aliases and paths are enough. A framework can compile those imports away before bundling, and import guards such as TanStack Start's import protection reported them as violations.

## 1.1.0

### Minor Changes

- db1c820: - The output JSX no longer holds empty `{}` children, strings in braces such as `class={'card'}`, or fragments around one element in a conditional branch. Solid's JSX transform lowers it to the same code as before.
  - New `tidy` option, on by default, to turn that off.

## 1.0.0

### Major Changes

- b7340c5: Support Solid 2.0. The optimizer targets `solid-js` 2 and `@solidjs/web`, and `solid-optimizer/vite` needs `@solidjs/vite-plugin` `^3.0.0` and `vite` 8 or 9. Solid 1.x users stay on `solid-optimizer@0`, which gets fixes from the `0.x` branch.

  The Babel plugin is replaced with a `compile` function. It runs on JSX before Solid's JSX transform. It inlines components into the JSX that uses them, so Solid creates fewer templates. It also folds constants and resolves `<Show>`, `<For>`, `<Repeat>`, `<Switch>`, and `<Dynamic>` when their props are constants. The SSR call removals from the Babel plugin are gone.

  Add `solid-optimizer/vite`, which replaces `@solidjs/vite-plugin` and takes the same options. Client builds that do not hydrate optimize each bundled chunk as a whole, so components inline across modules in the same chunk. Other builds optimize each module before Solid's JSX transform. Modules whose extension is listed in the `extensions` option, like `.mdx`, are optimized too, and an extension listed with `typescript: true` is parsed as TypeScript. `.tsrx` stays out, since the official plugin compiles it on its own path.

### Minor Changes

- 1883777: Build faster and map code exactly. The parser hands over its AST through shared memory, a pass that changes nothing no longer makes the next one parse again, and source maps are only made when the build writes them. The source map points each copied character at the character it copies: inlined JSX maps to the component's own JSX, a hoisted statement maps to where the component declares it, and a prop value maps to the call site's attribute.
- 1883777: Optimize code-split builds as well as single-chunk ones.

  - In chunk mode, components imported from other modules inline before bundling. The bundler then drops them and the runtime code only they used.
  - Each chunk is built with every component inlined that can be too, and the smaller of the two is kept, minified and gzipped. `examples/kobalte` drops from 18.20 kB to 12.28 kB gzipped.
  - The members that JSX tags like `<Button.Root>` read from a namespace import are imported by name, so the bundle does not build a namespace object for them.
  - A `ref` that names a variable, like `let el; <input ref={el} />`, keeps working in client builds that keep JSX through bundling. A chunk is still optimized when a component inlined there turns a spread into attributes that no module in the chunk used. Parentheses that Rolldown drops from `{(a, b)}` are put back.
  - The server entry a plugin generates, like the one `@solidjs/vite-plugin` generates with `start`, is read through its virtual module, so the server build inlines as many components as the client build and hydration meets the same markup.

- 1883777: Fold more constants.

  - `define` entries and `import.meta.env` values fold in every build, module mode included, when all build environments share the value. `import.meta.env.SSR` never folds, so a server build and its client build fold the same values. `compile` takes them as `globalConstants`.
  - Constants imported from other modules fold. `compile` takes them in `importedConstants`, and `readModuleConstants` reads them from a module. `solid-optimizer/vite` loads each imported module through the bundler, so a branch they fold away is gone before bundling, along with the built-ins and `lazy()` chunks only it used. A module is not loaded when the importer only uses its bindings as types.
  - Constants exported from a module with JSX fold in module mode as well as chunk mode, and a server build and its hydrating client build fold the same ones.
  - A `createMemo` whose computation folds to a literal becomes the literal at every call.
  - A signal that nothing writes becomes its value. When the setter is left out, as in `const [size] = createSignal(3)`, or nothing references it, and the value is a literal with no options, every call of the getter becomes the literal. This also works at module scope, and an exported getter stays. A memo whose value can be a promise or an async iterable is kept.
  - `createSignal` and `createStore` are marked `/* @__PURE__ */` when their first argument is a literal, an object, or an array, so the bundler drops one that folding left unused.

- 1883777: Lower control flow to cheaper code.

  - A `<Show>` without `keyed` becomes a ternary, which Solid's JSX transform compiles to one memo instead of a component and three memos. A `<Switch>` of such `<Match>`es becomes a chain of ternaries. The front page of `examples/hackernews` creates 186 computations instead of 402, and the demo's builds are 270 to 290 B smaller gzipped. Set `conditionals: false`, or `optimizer.conditionals: false` in the Vite plugin, to keep both.
  - A `<Show>` or `<Match>` with a callback child, like `{(user) => <Avatar user={user()} />}`, becomes a ternary too, when `when` reads names, members, and signal or memo getters. The tracker example's optimized build holds 10.7% less heap per mounted app.
  - `<Dynamic component={Card}>` becomes `<Card>` when `Card` is a component declared at the top level that nothing reassigns, so it can inline like any other call.
  - `<For>` over a constant list, including one written with `as const` or `satisfies`, unrolls into one copy of its row per item when that is no larger. The rows join the template around them.

- 4625ca6: Inline the components of headless libraries like Kobalte, which render through an alias, a `ref` array, `<Dynamic>`, and context.

  - A call through an alias, like `<Separator />` with `const Separator = SeparatorRoot`, inlines as a call of the component it names. An alias nothing uses is removed with the component.
  - Compound components inline, like `const Dialog = Object.assign(DialogRoot, { Trigger: DialogTrigger })`. `<Dialog>` is a call of `DialogRoot` and `<Dialog.Trigger>` is a call of `DialogTrigger`, when nothing writes to a member of the compound or of its root. The compound's statement goes away with its parts when nothing else reads it. This works where the compound and its calls are in one module or chunk.
  - A `ref` array at a call site can hold `void 0` and `untrack(() => target)`, like `ref={[setRef, untrack(() => merged.ref)]}` once the call site passes no `ref`.
  - `untrack(() => value)` folds to the value when the value is a constant.
  - Context providers whose readers are all visible are removed, and each `useContext` read gets the provider's value. Compound components like tabs and accordions merge into one template. Set `contexts: false` to turn it off. A provider stays around a value built from props by a function the optimizer does not know, like `mergeDefaultProps()`, or around a function declared outside it.
  - The size estimate measures a copy with the calls in it inlined, when the copy is what lets them inline, such as a call that spreads a `merge()` or `omit()` view.

- 1883777: Inline more components, and only where the output does not grow.

  - A component is inlined only where its copies are no larger than the calls and declaration they replace, so the optimized output is never larger than the plain one because of inlining. The Vite plugin counts which modules use each export, so a component copied from another module only counts its declaration when the importer is its only user. `alwaysInline` restores inlining every component that can be. The size estimate sees the top-level constants a copy folds, so a component that renders a constant list passed by name, like `rows={ROWS}`, inlines where that makes the output smaller.
  - Components imported from other modules inline in client, server, and hydrating builds. The server and client builds copy the same components, so the hydration keys still match. A component that only returns a call of a component from its own module, like an icon that wraps `<Icon>`, is not copied, since the copy saves nothing.
  - A component that spreads its props onto an element, like `<div {...props} />`, inlines. The spread becomes the attributes and children each call site passes.
  - A component that reads its props through `merge()` and `omit()` inlines. Each call site resolves the defaults it does not pass, and a spread of the rest becomes the attributes it passes.
  - A component called with a `ref` it forwards to an element, like `<Field ref={el} />` with `<input ref={props.ref} />`, inlines. The call site's `ref` moves to that element.
  - A component with statements inlines inside the child callback of `<For>` or `<Repeat>`, the child callback of `<Show>` or `<Match>` that takes the value, and the callback given to `render`. These callbacks run untracked once per item or value, like a component.
  - A component that has statements keeps the call when they assign to something declared outside it, like a counter at the top of the module, since a copy's statements run before the JSX around the call. `optimizer.report` gives these calls the reason `component-write`.
  - Solid's `children` helper becomes its JSX when it is read once as an element's child, so a component that resolves `props.children` this way merges its children into its template.
  - A derived arrow like `const label = () => (props.open ? 'Close' : 'Open')` becomes its body at each call, so a constant can fold and join the template. With more than one call, the body is copied only when that is no larger.
  - A call of an arrow function whose body is JSX becomes that JSX, when it is an element's child and its arguments are constants. A render prop called with a constant, such as `props.children(1)`, joins the template once the component is inlined.
  - Fold removes a `const`, or a `let` nothing writes to, inside a function when nothing reads it and its initializer has no side effects, so the component has no statement left and inlines where a statement has no place to go, such as a `<Show>` fallback.
  - A pass does not put an element where the HTML parser would move it, like a `<div>` inside a `<p>`. Each template is checked the way Solid checks it, and an element that would move stays in `{}`, inserted at runtime.

- 7a31faa: Add `optimizer.packages`, a list of packages whose components are copied into the modules that use them, like `['@kobalte/core']`.

  - A copy follows re-exports, like a library entry's `export { t as Button } from './button.jsx'`, and aliases, like `const Button = ButtonRoot`.
  - Copies from a listed package inline wherever they can be, so the bundler drops the originals and the runtime code only they used, even when the package lands in another chunk. The `vendor` build of `examples/kobalte` drops from 19.00 kB to 13.75 kB gzipped. `compile` takes `alwaysInlineComponents`, the components to inline wherever they can be.
  - A listed package that is external in a build, like a server build that leaves it to Node, gets a warning, since its components are not copied there.
  - A build does not hang when a listed package imports the app back through a virtual module, like SolidBase does with its theme's layout. Such a copy is skipped as `copy-cycle`. A copied component that imports a virtual module imports it by its specifier, and when the specifier means another module from the importer, the copy is skipped as `copy-virtual`.

- 1883777: Add `optimizer.report`, which lists each component call, provider, and memo the optimizer left alone, and why. `compile` takes `report` and returns the list in `skipped`. A package's own modules are left out, since the app cannot change what they leave alone. The app's calls of a package's components are still reported.

## 1.0.0-next.10

### Patch Changes

- 1cc124f: The source map now points each copied character at the character it copies. Inlined JSX maps to the component's own JSX, a hoisted statement maps to where the component declares it, and a prop value maps to the call site's attribute. Before, everything a pass wrote mapped to the start of what it replaced, so an error inside inlined code pointed at the call site. Code a pass writes itself, such as a folded constant or a renamed local, maps to what it replaces.

## 1.0.0-next.9

### Minor Changes

- a41962c: Fold now removes a `const`, or a `let` nothing writes to, inside a function when nothing reads it and its initializer has no side effects. Folding often leaves such a declaration behind, like `const size = 'sm'` once every read of `size` became `"sm"`. The component then had a statement, so it did not inline where a statement has no place to go, such as a `<Show>` fallback. It now inlines there.

### Patch Changes

- a94017a: `fold` no longer replaces a `let` with its initial value when a TypeScript namespace body or an enum initializer writes to it. Namespace bodies and enum initializers are now part of the scope analysis. `namespace A.B {}` now declares `A`, and an enum initializer reads earlier members of the enum before outer bindings.
- ebaf08d: `fold` no longer replaces a parameter default with a constant declared in the function body. When a parameter has a default or a computed key, the body now has its own scope, so `a = x` in `function C(props, a = x) { const x = "inner"; }` reads the outer `x`.

## 1.0.0-next.8

### Minor Changes

- 7892535: Compound components now inline, like Kobalte's `const Dialog = Object.assign(DialogRoot, { Trigger: DialogTrigger })`. `<Dialog>` is a call of `DialogRoot`, since `Object.assign` returns its first argument, and `<Dialog.Trigger>` is a call of `DialogTrigger`. The tags are renamed when nothing writes to a member of the compound or of its root. The compound's statement goes away with its parts when nothing else reads it.

  This works where the compound and its calls are in one module or chunk. Copying the parts of a compound from another module is not done yet.

### Patch Changes

- 2267cc5: A build no longer hangs when a package listed in `optimizer.packages` imports the app back through a virtual module. SolidBase does this with its theme's layout. The check that keeps two copies from waiting for each other now follows imports through listed packages and virtual modules. Such a copy is skipped as `copy-cycle`. It also leaves out imports only used as types, which TypeScript drops, and Node's built-ins.

  A copied component that imports a virtual module now imports it by its specifier, since the virtual module's id cannot be imported again. When the specifier means another module from the importer, the copy is skipped as `copy-virtual`.

- 50068ef: Keep statements without a semicolon apart. A pass can replace a read with text that starts with a parenthesis or a template literal, like `(p.close)()` for `props.close()`, which then continued the statement on the line before and called what it returned. Each statement that relies on a line break now ends with a semicolon before the passes run. A module that has nothing else to optimize stays as it was.

## 1.0.0-next.7

### Patch Changes

- 7b8f5ce: A pass no longer puts an element where the HTML parser would move it, which made Solid's JSX transform fail with "The HTML provided is malformed". `<p><Box /></p>`, where `Box` returns a `<div>`, used to become `<p><div>…</div></p>` once `Box` was inlined. The same happened when `<Show>`, `<For>`, or `<Dynamic>` resolved to such an element. Each template is now checked the way Solid checks it, by parsing it as HTML, and an element that would move stays in `{}`, inserted at runtime as before.
- 4f72e8d: Keep a memo whose value can be a promise or an async iterable. A memo waits for one, and the read it was inlined into took the value as it is, so Solid threw `SYNC_NODE_RECEIVED_ASYNC`. This covers `createMemo(() => new Promise(...))`, an object literal with `then`, and a memo with `equals: false` that returns a call or a member read. A memo with `equals: false` is still inlined when its value is a literal, a template, an operator result, or a fresh array, object, function, or JSX element.
- dcd039e: Move a component's statements to the `return` that holds its call. A function with several `return`s put every copy's statements before the first one, so a later `return` read bindings from a block it could not see and threw a `ReferenceError`.
- cdef3fc: A `<Show>` whose `fallback` is another `<Show>` that resolves to an expression no longer renders the expression's source as text. `<Show when={false} fallback={<Show when={false} fallback="a" />} />` rendered `"a"`, quotes included, because the outer `<Show>` read the inner one's already folded `"a"` as JSX.
- f508d9e: End a component's moved statements with a semicolon. A last statement without one failed to parse when it moved into an arrow function that returns JSX, and it joined the next moved statement when that one started with a parenthesis.
- 97b22e9: A text that a nested fold produced no longer merges with the JSX text beside it. `<span><Show when={true}><Show when={true}>a</Show></Show>` followed by `x` on the next line rendered `a x` instead of `ax`, because JSX turns a line break between two texts into a space once they are one text node. Nested fragments did the same.

## 1.0.0-next.6

### Minor Changes

- 134a9ab: A derived arrow like `const label = () => (props.open ? 'Close' : 'Open')` now becomes its body at each call, so a constant can fold and join the template. Each call has to come after the declaration with no arguments, and nothing else may use the arrow. With more than one call, the body is copied only when that is no larger.
- 22c45d7: `createSignal` and `createStore` are now marked `/* @__PURE__ */` when their first argument is a literal, an object, or an array, so the bundler drops one that folding left unused. `createContext` was already marked, along with `lazy`. A call given a function stays unmarked, since it creates a computation that runs it.
- e21fa51: A signal that nothing writes now becomes its value. When the setter is left out, as in `const [size] = createSignal(3)`, or nothing references it, and the value is a literal with no options, every call of the getter becomes the literal, so it can fold and join the template. This also works at module scope, and an exported getter stays.

## 1.0.0-next.5

### Minor Changes

- 9199722: A `<Show>` or `<Match>` with a callback child, like `{(user) => <Avatar user={user()} />}`, now becomes a ternary too. The body reads `when` again wherever it read the accessor, which only happens when `when` reads names, members, and signal or memo getters, like `user()` or `errors[id]`. The tracker example's optimized build holds 10.7% less heap per mounted app.
- a2b1810: A `<Show>` without a callback child or `keyed` now becomes a ternary, which Solid's JSX transform compiles to one memo instead of a component and three memos. A `<Switch>` of such `<Match>`es becomes a chain of ternaries.

  - The front page of `examples/hackernews` creates 186 computations instead of 402.
  - The demo's builds are 270 to 290 B smaller gzipped, since `Switch`, `Match`, and `children()` leave the bundle.
  - Set `conditionals: false`, or `optimizer.conditionals: false` in the Vite plugin, to keep both.

### Patch Changes

- 0830beb: `<For>` over a constant list written with `as const` or `satisfies`, like `const LINKS = [...] as const`, now unrolls like a list without them.
- 9fafdc9: An expression with type arguments, like `(() => <div />)<T>`, is now seen through the same as `as`, `satisfies`, and `!`, so it is optimized instead of passed through.

## 1.0.0-next.4

### Patch Changes

- d3b25f2: Rename the closing tag that inlining adds when a self-closing tag gets children through a spread. The copy renamed the opening tag but wrote the closing tag with the old name, so `<Root {...rest} />` became `<Root$1 ...>Saved</Root>` and the output did not parse.

## 1.0.0-next.3

### Patch Changes

- d3ea91f: Read the app's modules through a virtual entry, like the server entry `@solidjs/vite-plugin` generates with `start`. The usage index could not read such an entry, so the server build treated every export as used anywhere and inlined fewer components than the client build. Hydration then met different markup and failed.

## 1.0.0-next.2

### Minor Changes

- 4625ca6: Inline the components of headless libraries like Kobalte, which render through an alias, a `ref` array, and `<Dynamic>`.

  - A call through an alias, like `<Separator />` with `const Separator = SeparatorRoot`, inlines as a call of the component it names. An alias nothing uses is removed with the component.
  - A `ref` array at a call site can hold `void 0` and `untrack(() => target)`, like `ref={[setRef, untrack(() => merged.ref)]}` once the call site passes no `ref`.
  - `untrack(() => value)` folds to the value when the value is a constant.
  - The size estimate measures a copy with the calls in it inlined, when the copy is what lets them inline, such as a call that spreads a `merge()` or `omit()` view.
  - In chunk mode, a module that spreads onto `<Dynamic>` keeps the helpers a `ref` and a link need, so the chunk can still be optimized once `<Dynamic>` becomes an element.

- 7a31faa: Add `optimizer.packages`, a list of packages whose components are copied into the modules that use them, like `['@kobalte/core']`.

  - A copy follows re-exports, like a library entry's `export { t as Button } from './button.jsx'`, and aliases, like `const Button = ButtonRoot`.
  - Copies from a listed package inline wherever they can be, so the bundler drops the originals and the runtime code only they used, even when the package lands in another chunk. The `vendor` build of `examples/kobalte` drops from 19.00 kB to 13.75 kB gzipped.
  - A listed package that is external in a build, like a server build that leaves it to Node, gets a warning, since its components are not copied there.
  - `compile` takes `alwaysInlineComponents`, the components to inline wherever they can be.

### Patch Changes

- d2d334a: In chunk mode, build each chunk with every component inlined that can be too, and keep the smaller of the two, minified and gzipped. The size estimate weighs each component on its own, so it missed runtime code that only goes once every call is inlined, like `<Dynamic>`, `merge()`, and `omit()` behind Kobalte's components. `examples/kobalte` drops from 18.20 kB to 12.28 kB gzipped.
- 9e340f9: Keep a component as a call when its statements assign to something declared outside it, like a counter at the top of the module. A copy's statements run before the JSX around the call, so JSX that read the value saw every copy's write at once. `optimizer.report` gives these calls the reason `component-write`.
- 32343b1: Leave a package's own modules out of `optimizer.report`. They are compiled too, but the app cannot change what they leave alone, like Kobalte's own calls of `Polymorphic`. The app's calls of a package's components are still reported.

## 1.0.0-next.1

### Patch Changes

- 0948d25: Stop loading a module to read its constants when the importing module only uses its bindings as types, like `import { Config } from './config'` used in `const config: Config`. TypeScript drops such an import, so the module may be build-time only. Loading it brought its imports into the build, which failed on imports that do not resolve for the app's target and logged warnings for `node:` modules.

## 1.0.0-next.0

### Major Changes

- b7340c5: Targets Solid 2.0: `solid-js` 2 and `@solidjs/web`, with `@solidjs/vite-plugin` in the Vite plugin. Solid 1.x stays on the 0.x releases.

### Minor Changes

- 632fb35: Inline components that have statements inside the child callback of `<For>` or `<Repeat>`, the child callback of `<Show>` or `<Match>` that takes the value, and the callback given to `render`. These callbacks run untracked once per item or value, like a component, so the statements move into them.
- af97878: Replace Solid's `children` helper with its JSX when it is read once as an element's child. A component that resolves `props.children` this way now merges its children into its template once it is inlined.
- ff1bf8a: Replace a `createMemo` whose computation folds to a literal with the literal at every call. Such a memo reads no signals, so its value never changes.
- fb9033c: Remove context providers whose readers are all visible, and give each `useContext` read the provider's value. Compound components like tabs and accordions now merge into one template. Set `contexts: false` to turn it off.
- 5df5b7c: Inline components imported from other modules in server builds and builds that hydrate too. The server and client builds copy the same components, so the hydration keys still match.
- c14d550: In chunk mode, inline components imported from other modules before bundling. The bundler then drops them and the runtime code only they used, so code-split builds shrink as much as single-chunk ones.
- a79c057: Fold `define` entries and `import.meta.env` values in every build, module mode included, when all build environments share the value. `import.meta.env.SSR` never folds, so a server build and its client build fold the same values. `compile` takes them as `globalConstants`.
- 06da641: Turn `<Dynamic component={Card}>` into `<Card>` when `Card` is a component declared at the top level that nothing reassigns. The component can then inline like any other call.
- ae553db: Inline a component called with a `ref` it forwards to an element, like `<Field ref={el} />` with `<input ref={props.ref} />`. The call site's `ref` moves to that element.
- 43e63de: Fold constants imported from other modules. `compile` takes them in `importedConstants`, and `readModuleConstants` reads them from a module. `solid-optimizer/vite` loads each imported module through the bundler, so a branch they fold away is gone before bundling, along with the built-ins and `lazy()` chunks only it used.
- e59c432: Fold constants exported from a module with JSX, in module mode as well as chunk mode. A server build and its hydrating client build now fold them too, and fold the same ones.
- 6e08e9a: Inline components that read their props through `merge()` and `omit()`. Each call site resolves the defaults it does not pass, and a spread of the rest becomes the attributes it passes.
- 383f572: The Babel plugin is replaced with a `compile` function for Solid 2.0. It runs on JSX before Solid's JSX transform.
  It inlines components into the JSX that uses them, so Solid creates fewer templates.
  It also folds constants and resolves `<Show>`, `<For>`, `<Repeat>`, `<Switch>`, and `<Dynamic>` when their props are constants.
  The SSR call removals from the Babel plugin are gone.
- 3bf005e: Inline a component that spreads its props onto an element, like `<div {...props} />`. The spread becomes the attributes and children each call site passes.
- 40b96eb: Turn a call of an arrow function whose body is JSX into that JSX, when it is an element's child and its arguments are constants. A render prop called with a constant, such as `props.children(1)`, now joins the template once the component is inlined.
- a85033c: Inline a component only where its copies are no larger than the calls and declaration they replace, so the optimized output is never larger than the plain one because of inlining. The Vite plugin counts which modules use each export, so a component copied from another module only counts its declaration when the importer is its only user. `alwaysInline` restores inlining every component that can be.
- 8d171e2: Add `optimizer.report`, which lists each component call, provider, and memo the optimizer left alone, and why. `compile` takes `report` and returns the list in `skipped`.
- 016ae6a: Unroll `<For>` over a constant list, like a navigation bar's links, into one copy of its row per item when that is no larger. The rows then join the template around them.
- cc7ad74: Add `solid-optimizer/vite`, which replaces `@solidjs/vite-plugin` and takes the same options.
  Client builds that do not hydrate optimize each bundled chunk as a whole, so components inline across modules in the same chunk.
  Other builds optimize each module before Solid's JSX transform.

### Patch Changes

- 3093c0a: Fix a `ref` that names a variable, like `let el; <input ref={el} />`, in client builds that keep JSX through bundling. The bundler only saw `el` read, so it folded later reads of `el` to `undefined`.
- 147b4c4: Stop copying a component into another module when it only returns a call of a component from its own module, like an icon that wraps `<Icon>`. The copy saved nothing at the call site, and moving its markup out of its module made both compress worse.
- 4424b21: Measure a component's copy with the top-level constants its module declares, so the size estimate sees a list or condition that the copy folds once inlined. A component that renders a constant list passed by name, like `rows={ROWS}`, now inlines where that makes the output smaller.
- 31cb0a1: Build faster. The parser hands over its AST through shared memory, a pass that changes nothing no longer makes the next one parse again, and source maps are only made when the build writes them.
- 5d8ea15: Fix chunk-mode builds that failed with "JSX expressions may not use the comma operator". Rolldown and Vite print `{(a, b)}` without its parentheses, and the plugin now puts them back.
- a85033c: In chunk mode, import the members that JSX tags like `<Button.Root>` read from a namespace import by name, so the bundle does not build a namespace object for them.
- a00bfc8: Keep a context provider around a value built from props by a function the optimizer does not know, like `mergeDefaultProps()`, or around a function declared outside it. Reading them can run code that reads the context.
- 5842543: Keep optimizing a client chunk when a component inlined there turns a spread into attributes, like `class`, that no module in the chunk used. The chunk was lowered without optimizing it.

## 0.4.1

### Patch Changes

- 4414304: Stop loading a module to read its constants when the importing module only uses its bindings as types, like `import { Config } from './config'` used in `const config: Config`. TypeScript drops such an import, so the module may be build-time only. Loading it brought its imports into the build, which failed on imports that do not resolve for the app's target and logged warnings for `node:` modules.

## 0.4.0

### Minor Changes

- 71b8ffb: Inline a component that spreads its props onto an element, like `<div {...props} />`. The spread becomes the attributes and children each call site passes.
- f133c07: Add `optimizer.report`, which lists each component call, provider, and memo the optimizer left alone, and why. `compile` takes `report` and returns the list in `skipped`.

### Patch Changes

- dd12517: Fix a `ref` that names a variable, like `let el; <input ref={el} />`, in client builds that keep JSX through bundling. The bundler only saw `el` read, so it folded later reads of `el` to `undefined`.
- 9820693: Stop copying a component into another module when it only returns a call of a component from its own module, like an icon that wraps `<Icon>`. The copy saved nothing at the call site, and moving its markup out of its module made both compress worse.
- 92b5d6f: Build faster. The parser hands over its AST through shared memory, a pass that changes nothing no longer makes the next one parse again, source maps are only made when the build writes them, and the helpers a module needs are read without printing its lowered code. The solid-ui example builds in about 3.6 s instead of 8 to 24 s.
- bd74b0b: Keep optimizing a client chunk when a component inlined there turns a spread into attributes, like `class`, that no module in the chunk used. The chunk was lowered without optimizing it.

## 0.3.0

### Minor Changes

- fb9033c: Remove context providers whose readers are all visible, and give each `useContext` read the provider's value. Compound components like tabs and accordions now merge into one template. Set `contexts: false` to turn it off.
- 5df5b7c: Inline components imported from other modules in server builds and builds that hydrate too. The server and client builds copy the same components, so the hydration keys still match.
- c14d550: In chunk mode, inline components imported from other modules before bundling. The bundler then drops them and the runtime code only they used, so code-split builds shrink as much as single-chunk ones.
- 43e63de: Fold constants imported from other modules. `compile` takes them in `importedConstants`, and `readModuleConstants` reads them from a module. `solid-optimizer/vite` loads each imported module through the bundler, so a branch they fold away is gone before bundling, along with the built-ins and `lazy()` chunks only it used.
- 6e08e9a: Inline components that read their props through `mergeProps()` and `splitProps()`. Each call site resolves the defaults it does not pass, and a spread of the rest becomes the attributes it passes.
- 46eb360: The Babel plugin is replaced with a `compile` function for Solid 1.x. It runs on JSX before Solid's JSX transform.
  It inlines components into the JSX that uses them, so Solid creates fewer templates.
  It folds constants and resolves `<Show>`, `<For>`, `<Index>`, `<Switch>`, and `<Dynamic>` when their props are constants, and inlines memos whose caching does nothing.
  `solid-optimizer/vite` replaces `vite-plugin-solid` and takes the same options.
  The `server` option replaces the Babel plugin's SSR rewrites. It now leaves hydration keys intact and keeps arguments with side effects.
- e7f10bc: Inline a component only where its copies are no larger than the calls and declaration they replace, so the optimized output is never larger than the plain one because of inlining. The Vite plugin counts which modules use each export, so a component copied from another module only counts its declaration when the importer is its only user. `alwaysInline` restores inlining every component that can be.

### Patch Changes

- abf2ff2: Build modules with no code, like the empty chunks some libraries ship, instead of failing.
- 5d8ea15: Fix chunk-mode builds that failed with "JSX expressions may not use the comma operator". Rolldown and Vite print `{(a, b)}` without its parentheses, and the plugin now puts them back.
- e7f10bc: In chunk mode, import the members that JSX tags like `<Button.Root>` read from a namespace import by name, so the bundle does not build a namespace object for them.
- d977144: Keep a context provider around a value built from props by a function the optimizer does not know, like `mergeDefaultProps()`, or around a function declared outside it. Reading them can run code that reads the context.
