import { writeFileSync } from "node:fs";

import { createOpenApiDocument } from "../dist/openapi.js";

writeFileSync(new URL("../dist/openapi.json", import.meta.url), `${JSON.stringify(createOpenApiDocument(), null, 2)}\n`);
