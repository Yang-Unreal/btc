import { fileURLToPath } from "node:url";
import solid from "@solidjs/vite-plugin";
import tailwindcss from "@tailwindcss/vite";
import { fileRoutes } from "filesystem-routing/vite";
import { defineConfig } from "vite";

export default defineConfig({
	resolve: {
		alias: {
			"~": fileURLToPath(new URL("./src", import.meta.url)),
		},
	},
	plugins: [
		tailwindcss(),
		solid({
			ssr: true,
			serverFunctions: false,
			extensions: [".jsx", ".tsx"],
			start: {
				middleware: "./src/middleware.ts",
				serverSetup: "./src/server-setup.ts",
				nodeServer: true,
			},
		}),
		fileRoutes({ httpMethods: true }),
	],
});
