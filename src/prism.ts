import Prism from "prismjs/components/prism-core.js";

Prism.manual = true;
// Prism's language files register themselves on this global.
Object.assign(globalThis, { Prism });

export default Prism;
