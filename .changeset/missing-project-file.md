---
'solid-optimizer': patch
---

Skip an import that resolves to a missing file in the project, like a Babel macro module a later plugin compiles away, instead of failing the build with `UNLOADABLE_DEPENDENCY`.
