import { useIsRouting } from "@solidjs/router";
import { createEffect, createSignal, onCleanup } from "solid-js";

/**
 * Top-of-page progress hint for a slow navigation.
 *
 * Solid Router 2.0 resolves the next route (code + data) *before* it commits,
 * keeping the current page on screen meanwhile - so a route-level skeleton can
 * never line up with the incoming page, and the shell would flash an empty
 * block for nothing. What can be observed is `useIsRouting()`: this bar shows
 * only once a navigation has been in flight for a beat, so warm clicks (which
 * land in a few frames) never make it appear.
 */
export default function RouteProgress() {
	const isRouting = useIsRouting();
	const [visible, setVisible] = createSignal(false);

	let revealTimer: number | undefined;

	createEffect(
		() => isRouting(),
		(routing) => {
			if (routing) {
				if (revealTimer === undefined) {
					revealTimer = window.setTimeout(() => {
						revealTimer = undefined;
						setVisible(true);
					}, 160);
				}
				return;
			}
			if (revealTimer !== undefined) {
				window.clearTimeout(revealTimer);
				revealTimer = undefined;
			}
			setVisible(false);
		},
	);

	onCleanup(() => {
		if (revealTimer !== undefined) window.clearTimeout(revealTimer);
	});

	return (
		<div
			class="route-progress"
			data-visible={visible() ? "true" : "false"}
			role="status"
			aria-live="polite"
		>
			<span class="sr-only">Loading page</span>
		</div>
	);
}
