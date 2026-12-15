import { Title } from "@solidjs/meta";
import { Loading } from "solid-js";
import "./app.css";
import Layout from "./components/Layout";
import RouteProgress from "./components/RouteProgress";
import { Router } from "./router";

export default function App() {
	return (
		<Router>
			{(props) => (
				<>
					<Title>Directive | System</Title>
					<RouteProgress />
					<Layout>
						<Loading>{props.children}</Loading>
					</Layout>
				</>
			)}
		</Router>
	);
}
