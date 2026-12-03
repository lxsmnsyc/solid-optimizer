---
'solid-optimizer': patch
---

Inline a component that returns a fragment as its children when the call sits among an element's children, since Solid's JSX transform rejects a fragment there. A fragment that starts or ends with text keeps its call (`fragment-text`), since its text would join the text around the call.
