# solid-optimizer

pnpm monorepo. Read `CONTRIBUTING.md` for setup and the commands.

## Layout

- `packages/solid-optimizer`: the package. `src/compile.ts` runs the passes (`inline.ts`, `provider.ts`, `memo.ts`, `fold.ts`, `conditional.ts` and the rest). `src/vite/` holds the Vite plugin, exported as `solid-optimizer/vite`.
- `examples/`: apps built with and without the optimizer by `pnpm bench`. `examples/hackernews/src` comes from another repository; keep its formatting.
- `benchmarks/runtime`: runtime benchmarks. `pnpm bench:runtime` writes `results*.md`.
- `website`: the docs site and REPL (Vite, built with the optimizer). Docs pages are in `website/src/content/docs`.
- `debates/`: goal debates. Evidence and ledgers are kept as they ran.
- `roadmap.md`, `strategy.md`, `build-phases.md`: what is left to do, how each rewrite is decided, and how the Vite plugin runs. Update them when a change affects what they say.

## Build and test

The examples and the website import `solid-optimizer` from its `dist`. Build it before linting, type-checking, testing examples or running the website.

```bash
pnpm build
cd packages/solid-optimizer && npx vitest run test/inline.test.ts
```

- The root `README.md` is a copy of `packages/solid-optimizer/README.md`, and `test/readme.test.ts` checks it. Edit the package README and copy it over.
- Run oxlint and oxfmt only on the files you changed. Changesets are not formatted.
- Follow the TypeScript style: for-of loops instead of callback Array methods, function declarations whose names start with a verb.

## Optimizer rules

- Every rewrite renders the same DOM and updates it the same way as the unoptimized build. `strategy.md` records what each pass may treat as the same.
- When a pass leaves something alone, it reports a reason code. A new code goes in the Report section of the package README and in `website/src/content/docs/reference/reasons.md`.

## Branches and releases

- `main` targets Solid 2. `0.x` holds Solid 1 fixes and releases from there. Ignore Solid 1 unless asked.
- A change that takes several pull requests targets a `story/<topic>` branch, which merges into `main` in one go.
- Pull requests open as drafts. CI skips drafts and runs once they are marked ready.
- Add a changeset (`pnpm cs:add`) for any change users of the package see: `patch` for fixes, `minor` for new features. Skip it for tests, docs, CI, benchmarks and the website.

## Website

The site is on Cloudflare Pages at https://solid-optimizer.pages.dev, built by the Pages Git integration. Its settings live in the Cloudflare dashboard:

- Production branch `main`, root directory `website`.
- Build command `pnpm --filter solid-optimizer build && pnpm build`, output directory `dist/client`.
- Build watch paths: `website/*`, `packages/solid-optimizer/*`, `package.json`, `pnpm-lock.yaml`.

`pnpm build` in `website` builds with Vite, then `scripts/prerender.ts` writes every page to `dist/client` as HTML. Cloudflare Pages serves `404.html` for paths with no file.

- The REPL needs a cross-origin isolated page. `website/public/_headers` sets `Cross-Origin-Opener-Policy` and `Cross-Origin-Embedder-Policy` in production, and `vite.config.ts` sets them for `dev` and `preview`. Change both together.
- `SITE_URL` in `vite.config.ts` gives the absolute URLs that link previews need. Set the `SITE_URL` environment variable to build for another host.
- After changing `scripts/og.html`, run `pnpm og` to render `public/og.png`.
- `scripts/word-budget.ts` fails the build when the landing page goes over its word budget.
- The old Vercel project (`solid-optimizer.vercel.app`) only redirects to the Pages domain. `website/vercel.json` holds the redirect. Do not add features there.
