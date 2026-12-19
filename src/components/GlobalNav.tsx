import { type Component, onSettled } from "solid-js";
import { globalStore } from "../lib/store";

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
	const { loadSettings, loadPortfolio } = globalStore;

	onSettled(() => {
		void loadSettings();
		void loadPortfolio();
	});

	return (
		<nav class="sticky top-0 z-50 w-full bg-[var(--color-bg)]/88 backdrop-blur-md border-b border-[var(--color-border)]">
			<div class="w-full px-4 sm:px-6 lg:px-8">
				<div class="flex justify-between items-center h-16">
					{/* Brand */}
					<div class="flex items-center gap-3">
						<a
							href="/"
							class="flex items-center gap-2.5 rounded-lg px-1.5 py-1 hover:opacity-90 transition-opacity duration-150 data-pending:opacity-60"
						>
							<div class="w-8 h-8 rounded-lg bg-[var(--color-surface-elevated)] border border-[var(--color-border)] flex items-center justify-center">
								<IconTerminal class="w-4 h-4 text-indigo-400" />
							</div>
							<span class="hidden sm:block font-semibold text-xs tracking-[0.18em] text-slate-100 leading-none uppercase">
								Homepage
							</span>
						</a>
					</div>

					{/* Navigation Links */}
					<div class="flex gap-1.5 sm:gap-2 items-center">
						<a
							href="/trade"
							class="flex items-center gap-2 px-3 py-1.5 rounded-lg border border-transparent text-slate-400 hover:text-slate-100 hover:bg-white/[0.04] transition-[background-color,border-color,color,opacity] duration-150 data-active:bg-[var(--color-success-soft)] data-active:border-emerald-500/35 data-active:text-emerald-300 data-pending:opacity-60"
						>
							<span class="w-1.5 h-1.5 rounded-full bg-emerald-400/90" />
							<span class="text-[11px] font-semibold uppercase tracking-[0.12em] leading-none">
								Trade
							</span>
						</a>

						<a
							href="/profile"
							class="flex items-center gap-2 px-3 py-1.5 rounded-lg border border-transparent text-slate-400 hover:text-slate-100 hover:bg-white/[0.04] transition-[background-color,border-color,color,opacity] duration-150 data-active:bg-[var(--color-accent-soft)] data-active:border-indigo-500/35 data-active:text-indigo-300 data-pending:opacity-60"
						>
							<span class="w-1.5 h-1.5 rounded-full bg-indigo-400/90" />
							<span class="text-[11px] font-semibold uppercase tracking-[0.12em] leading-none">
								Portfolio
							</span>
						</a>
					</div>
				</div>
			</div>
		</nav>
	);
};

export default GlobalNav;
