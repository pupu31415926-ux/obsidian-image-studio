// The review that a release goes through uses an older version of the rules than the newest one on npm,
// and it is stricter in places: version 1.10.0 passed `npm run lint` and was turned down all the same.
// `npm run lint:review` checks with that version, for errors only.
import { rmSync } from "node:fs";
import reviewed from "eslint-plugin-obsidianmd-review";
import { configFor } from "./eslint.config.mjs";

// both versions keep what they know about Obsidian's API in this file, in different formats
rmSync(new URL("node_modules/.cache/eslint-plugin-obsidianmd/since-map.json", import.meta.url), { force: true });

export default configFor(reviewed);
