import { Title } from "@solidjs/meta";
import PriceAlerts from "../components/PriceAlerts";

export default function Profile() {
	return (
		<div class="min-h-[calc(100dvh-4rem)] text-slate-200 selection:bg-indigo-500/30">
			<Title>Portfolio & Alerts | Directive</Title>
			<div class="max-w-4xl mx-auto px-4 sm:px-6 lg:px-8 py-6 sm:py-10">
				<PriceAlerts />
			</div>
		</div>
	);
}
