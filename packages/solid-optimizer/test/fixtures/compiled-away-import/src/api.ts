// A server module. A framework plugin replaces its body for the client and drops this import.
import { secret } from './secret';

export function loadGreeting() {
  return `Hello ${secret}`;
}
