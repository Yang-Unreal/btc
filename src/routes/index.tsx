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
		<div class="w-full px-4 sm:px-6 lg:px-8 py-4">
			<Title>Titan Terminal | Crypto Analytics</Title>

			<section>
				<BTCChart
					fallback={
						<div class="directive-card overflow-hidden">
							<div class="chart-header-placeholder bg-[var(--color-surface)] border-b border-[var(--color-border)] flex items-center px-3 gap-2">
								<div class="h-5 w-24 rounded-md terminal-skeleton" />
								<div class="h-5 w-16 rounded-md terminal-skeleton hidden sm:block" />
								<div class="h-5 w-40 rounded-md terminal-skeleton hidden sm:block" />
							</div>
							<div class="chart-viewport flex items-center justify-center bg-[var(--color-surface)]">
								<div class="flex items-center gap-2.5 text-[11px] font-mono text-slate-400 tracking-wider uppercase">
									<span class="w-3.5 h-3.5 rounded-full border border-white/15 border-t-indigo-400 animate-spin" />
									<span>Loading chart</span>
								</div>
							</div>
						</div>
					}
				/>
			</section>
		</div>
	);
}
