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
							<div class="directive-card h-[calc(100vh-10rem)] flex items-center justify-center bg-[#0b0e14]">
								<span class="text-[10px] font-bold text-indigo-400 uppercase tracking-[0.3em]">
									Initializing Chart Terminal
								</span>
							</div>
						}
					/>
				</section>
			</div>
		</div>
	);
}
