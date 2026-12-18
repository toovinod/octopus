import { AgentKind, AgentAuthMode, AgentInfo } from "./AgentSession.ts";
import { Rpc, RpcGroup } from "effect/rpc";
import { Schema } from "effect";

const revision = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const projectId = Schema.NullOr(Schema.NonEmptyString);
export const ProviderRule = Schema.Literals(["inherit", "enable", "disable"]);
export const Profile = Schema.Struct({
	id: Schema.NonEmptyString,
	agent: AgentKind,
	billing: AgentAuthMode,
	displayName: Schema.NonEmptyString,
	authEpoch: revision,
	configRev: revision,
	globalEnabled: Schema.Boolean,
	rule: ProviderRule,
	enabled: Schema.Boolean,
	preferred: Schema.Boolean,
	blocked: Schema.NullOr(Schema.Literals(["administrator", "disabled", "unsupported"])),
});
export const RegistryView = Schema.Struct({ revision, projectId, instances: Schema.Array(Profile) });
export type RegistryView = typeof RegistryView.Type;
export const ChangeProvider = Schema.Struct({
	version: Schema.Int,
	projectId,
	expectedRevision: revision,
	instanceId: Schema.NonEmptyString,
	change: Schema.Union([
		Schema.Struct({ kind: Schema.Literal("availability"), rule: ProviderRule }),
		Schema.Struct({ kind: Schema.Literal("preference"), preferred: Schema.Boolean }),
	]),
});
export type ChangeProvider = typeof ChangeProvider.Type;
export class RegistryError extends Schema.TaggedError<RegistryError>()("RegistryError", {
	code: Schema.Literals(["ProtocolMismatch", "NotFound", "InvalidRule", "Disabled", "RevisionConflict", "Storage"]),
}) {}
export const CliStatus = Schema.Struct({
	installed: Schema.NullOr(Schema.String),
	latest: Schema.NullOr(Schema.String),
	method: Schema.Literals(["native", "npm", "manual"]),
	state: Schema.Literals(["current", "available", "unknown", "busy", "failed", "missing"]),
});
export type CliStatus = typeof CliStatus.Type;
export const ProviderRpcs = RpcGroup.make(
	Rpc.make("addProviderProfile", {
		payload: { agent: AgentKind, displayName: Schema.NonEmptyString, expectedRevision: revision },
		success: RegistryView,
		error: RegistryError,
	}),
	Rpc.make("providerCli", {
		payload: { agent: AgentKind, updateFrom: Schema.NullOr(Schema.String) },
		success: CliStatus,
	}),
	Rpc.make("providerRegistry", {
		payload: { version: Schema.Int, projectId },
		success: RegistryView,
		error: RegistryError,
	}),
	Rpc.make("changeProvider", { payload: ChangeProvider, success: RegistryView, error: RegistryError }),
	Rpc.make("providerCapabilities", {
		payload: { version: Schema.Int, projectId },
		success: Schema.Struct({ registry: RegistryView, agents: Schema.Array(AgentInfo) }),
		error: RegistryError,
	}),
);
