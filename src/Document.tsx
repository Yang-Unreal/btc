import { HydrationScript } from "@solidjs/web";
import type { ParentComponent } from "solid-js";
// The @font-face rules live in app.css and reference these files relatively, so
// Vite fingerprints them and the server marks them immutable. Importing them
// here (instead of hard-coding `/fonts/...` from public/) gives the preload the
// exact hashed URL the CSS will request — one copy, one cache entry.
import interFontUrl from "./assets/fonts/inter-latin-var.woff2?url";

const Document: ParentComponent = (props) => {
	return (
		<html lang="en">
			<head>
				<meta charset="utf-8" />
				<meta name="viewport" content="width=device-width, initial-scale=1" />
				<link rel="icon" href="/favicon.ico" />
				{/* Only the UI face (Inter) is preloaded: it is the bulk of the
				    first paint (every label and price). JetBrains Mono is 40 kB
				    more and is discovered from the stylesheet as soon as it
				    arrives, which measured better on a throttled 3G link than
				    preloading both. `crossorigin` is required for font fetches
				    even when the file is same-origin. */}
				<link
					rel="preload"
					href={interFontUrl}
					as="font"
					type="font/woff2"
					crossorigin="anonymous"
				/>
				<title>Directive | System</title>
				<HydrationScript />
			</head>
			<body>{props.children}</body>
		</html>
	);
};

export default Document;
