// A macro module that a Babel plugin compiles away. It has no file on disk.
import { t } from 'macro:i18n';

export function App() {
  return <h1>{t('Hello')}</h1>;
}
