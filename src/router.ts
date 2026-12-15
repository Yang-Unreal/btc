import { pageRoutes } from "virtual:file-routes";
import { createRouter, intentPreload, pendingLinks } from "@solidjs/router";
import { fileRoutes } from "@solidjs/router/fs";

export const Router = createRouter({
	routes: fileRoutes(pageRoutes),
	// Warm a route's code as soon as the pointer rests on (or focuses) one of its
	// links - typically well before the click - so on a slow link the Trade and
	// Portfolio chunks are already in the module cache when navigation starts.
	preloadLinks: intentPreload(),
	// Mark the clicked link with `data-pending` while its route is in flight, so
	// a cold navigation shows immediate feedback instead of a frozen page (the
	// router keeps the previous route on screen until the new one is ready).
	links: pendingLinks,
});
export const { paths } = Router;
