import { Context, Duration } from "effect";

export const AgentProbeSettings = Context.Reference<{
	// How long an agent probe or Claude SDK control request may take. A CLI that hangs
	// then shows as unavailable instead of keeping the app from loading.
	readonly timeout: Duration.Duration;
}>("octopus/daemon/sessions/AgentProbeSettings", {
	defaultValue: () => ({ timeout: Duration.seconds(15) }),
});
