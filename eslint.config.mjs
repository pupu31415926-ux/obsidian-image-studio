// eslint.config.mjs — the same rules Obsidian's automated plugin review uses
import { defineConfig, globalIgnores } from "eslint/config";
import obsidianmd from "eslint-plugin-obsidianmd";

/** What the end-to-end tests put on the page they run in (see tests/e2e). */
const pageGlobals = ["copied", "count", "differ", "lab", "nextFrame", "pixels", "pixelsMB", "plain", "popup", "stopCounting"];

/** The configuration for one version of the rules (see eslint.review.mjs for the other). */
export const configFor = (rules) =>
	defineConfig([
		globalIgnores(["node_modules", "main.js"]),
		...rules.configs.recommended,
		{
			languageOptions: {
				parserOptions: {
					projectService: {
						allowDefaultProject: ["*.mjs", "tests/*.mjs", "tests/e2e/*.mjs"],
						maximumDefaultProjectFileMatchCount_THIS_WILL_SLOW_DOWN_LINTING: 30,
					},
				},
			},
		},
		{
			files: ["tests/**"],
			languageOptions: { globals: Object.fromEntries(pageGlobals.map((name) => [name, "readonly"])) },
			rules: { "no-restricted-globals": "off" }, // `fetch` stands in for Obsidian's requestUrl
		},
		{
			// these run in Node, not in Obsidian
			files: ["*.mjs", "tests/**"],
			rules: { "obsidianmd/no-nodejs-modules": "off" },
		},
	]);

export default configFor(obsidianmd);
