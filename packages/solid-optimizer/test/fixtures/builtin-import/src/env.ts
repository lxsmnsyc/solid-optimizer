// A runtime built-in, like `cloudflare:workers` in a Worker build. The bundler leaves it external.
import { env } from 'runtime:env';

export function greeting() {
  return `Hello ${String(env.NAME ?? '')}`;
}
