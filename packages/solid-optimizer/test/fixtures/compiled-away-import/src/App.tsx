import { loadGreeting } from './api';

export function App() {
  return <h1>{loadGreeting()}</h1>;
}
