---
'solid-optimizer': patch
---

Resolve the imports read from files on disk, for the cycle check and the usage index, without other plugins' `resolveId` hooks where aliases and paths are enough. A framework can compile those imports away before bundling, and import guards such as TanStack Start's import protection reported them as violations.
