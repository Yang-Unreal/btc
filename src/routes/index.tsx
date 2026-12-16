import { Title } from "@solidjs/meta";
import { clientOnly } from "@solidjs/web";
import { onSettled } from "solid-js";

const BTCChart = clientOnly(() => import("~/components/BTCChart"));

export default function Home() {
	onSettled(() => {
		if ("scrollRestoration" in history) {
			history.scrollRestoration = "manual";
		}
		window.scrollTo({ top: 0, left: 0, behavior: "instant" });
	});

	return (
		<div class="w-full px-4 sm:px-6 lg:px-8 py-4 bg-[#09090b]">
			<Title>Titan Terminal | Crypto Analytics</Title>

			{/* Main Grid Layout */}
			<div class="space-y-16">
				{/* 1. Technical Analysis */}
				<section>
					<BTCChart
						fallback={
							// The chart is client-only (it would otherwise fetch history on
							// the server), so this reserves the exact height of the real
							// card — header included. Without it the card grows on mount and
							// pushes the page down, which was the last big mobile shift.
							<div class="directive-card overflow-hidden">
								<div class="chart-header-placeholder bg-[#05051a] sm:bg-[#151921]" />
								<div class="chart-viewport flex items-center justify-center bg-[#0b0e14]">
									<span class="text-[10px] font-bold text-indigo-400 uppercase tracking-[0.3em]">
										Initializing Chart Terminal
									</span>
								</div>
							</div>
						}
					/>
				</section>
			</div>
		</div>
	);
}
