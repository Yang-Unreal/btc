import { type Component, onSettled } from "solid-js";
import { getSettings } from "../lib/settings-client";

const IconTerminal: Component<{ class?: string }> = (props) => (
	<svg
		class={props.class}
		fill="none"
		viewBox="0 0 24 24"
		stroke="currentColor"
		stroke-width="1.8"
		aria-hidden="true"
	>
		<path
			stroke-linecap="round"
			stroke-linejoin="round"
			d="M8 9l3 3-3 3m5 0h3M5 20h14a2 2 0 002-2V6a2 2 0 00-2-2H5a2 2 0 00-2 2v12a2 2 0 002 2z"
		/>
	</svg>
);

const GlobalNav: Component = () => {
	onSettled(() => {
		void getSettings().catch(() => {
			// Settings fetch failures are handled by feature views.
		});
	});

	return (
		<nav class="sticky top-0 z-50 w-full bg-[#0e1017] border-b border-[#1c1f2b]">
			<div class="w-full px-3 sm:px-6 lg:px-8">
				<div class="flex justify-between items-center h-14 sm:h-16">
					{/* Brand */}
					<a
						href="/"
						aria-label="Chart terminal home"
						class="flex items-center gap-2.5 rounded-[8px] px-1 py-1 hover:opacity-90 transition-opacity duration-100 data-pending:opacity-60 shrink-0"
					>
						<div class="w-8 h-8 rounded-[8px] bg-[#171a24] border border-[#2b3042] flex items-center justify-center">
							<IconTerminal class="w-4 h-4 text-[#818cf8]" />
						</div>
						<span class="hidden sm:block font-semibold text-[12px] tracking-[0.16em] text-[#f1f5f9] leading-none uppercase">
							Terminal
						</span>
					</a>

					{/* Navigation Links + Right Environment Label */}
					<div class="flex h-full items-center gap-1 sm:gap-2">
						<div class="flex h-full items-center gap-1 sm:gap-2">
							<a
								href="/trade"
								class="relative -mb-px flex h-full items-center gap-1.5 px-2.5 sm:px-3.5 border-b-2 border-transparent text-[#94a3b8] hover:text-[#f1f5f9] transition-colors duration-100 data-active:border-[#6366f1] data-active:text-[#f1f5f9] data-pending:opacity-60"
							>
								<span class="w-1.5 h-1.5 rounded-full bg-[#00d68f]/90" />
								<span class="text-[11px] font-semibold uppercase tracking-[0.12em] leading-none">
									Trade
								</span>
							</a>

							<a
								href="/profile"
								class="relative -mb-px flex h-full items-center gap-1.5 px-2.5 sm:px-3.5 border-b-2 border-transparent text-[#94a3b8] hover:text-[#f1f5f9] transition-colors duration-100 data-active:border-[#6366f1] data-active:text-[#f1f5f9] data-pending:opacity-60"
							>
								<span class="w-1.5 h-1.5 rounded-full bg-[#818cf8]/90" />
								<span class="text-[11px] font-semibold uppercase tracking-[0.12em] leading-none">
									Alerts
								</span>
							</a>
						</div>

						<div
							class="hidden md:block w-px h-5 bg-[#1c1f2b] mx-1.5 shrink-0"
							aria-hidden="true"
						/>
						<span class="hidden md:inline-flex items-center px-2 py-1 rounded-[6px] bg-[#12151f] border border-[#1c1f2b] font-mono text-[10px] font-medium uppercase tracking-[0.14em] text-[#64748b] leading-none shrink-0">
							Hyperliquid Perp
						</span>
					</div>
				</div>
			</div>
		</nav>
	);
};

export default GlobalNav;
