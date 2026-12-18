import { Rpc, RpcGroup } from "effect/rpc";
import { Schema } from "effect";

const id = Schema.String.check(Schema.isPattern(/^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,159}$/));
const serial = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
export const EnvironmentId = id.pipe(Schema.brand("EnvironmentId"));
export const ThreadId = id.pipe(Schema.brand("ThreadId"));
export const TaskId = id.pipe(Schema.brand("TaskId"));
export const AttemptId = id.pipe(Schema.brand("AttemptId"));
export const RunId = id.pipe(Schema.brand("RunId"));
export const CommandId = id.pipe(Schema.brand("CommandId"));
export const GrantId = id.pipe(Schema.brand("GrantId"));
export const ProviderInstanceId = id.pipe(Schema.brand("ProviderInstanceId"));
const support = Schema.Literals(["yes", "no", "unknown"]);
export const WorkspaceCapabilities = Schema.Struct({
	enforcedReadOnly: support,
	writes: support,
	shell: support,
	network: support,
	sandbox: support,
	isolation: support,
	snapshot: support,
});
export const WorkspaceSource = Schema.Union([
	Schema.Struct({ kind: Schema.Literal("folder"), root: id, generation: serial }),
	Schema.Struct({
		kind: Schema.Literal("git"),
		repo: id,
		commit: Schema.String.check(Schema.isPattern(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/)),
	}),
	Schema.Struct({
		kind: Schema.Literal("snapshot"),
		manifest: id,
		digest: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/)),
		generation: serial,
	}),
]);
export const MachineGrant = Schema.Struct({
	id: GrantId,
	subject: id,
	environment: EnvironmentId,
	projects: Schema.Array(id),
	operations: Schema.Array(id),
	epoch: serial,
	expires: Schema.optionalKey(serial),
	revoked: Schema.Boolean,
});
const billing = Schema.Literals(["subscription", "apiKey"]);
const profile = {
	environment: EnvironmentId,
	providerInstanceId: ProviderInstanceId,
	driver: id,
	account: id,
	billing,
	configRev: serial,
	authEpoch: serial,
};
export const InstanceConfig = Schema.Struct({
	...profile,
	displayName: Schema.NonEmptyString,
	mechanism: Schema.Literals(["native", "managedProfile", "apiKey"]),
	active: Schema.Boolean,
	defaultEnabled: Schema.Boolean,
	profileRef: id,
	credentialRef: Schema.optionalKey(id),
});
export const Binding = Schema.Struct({
	...profile,
	project: id,
	model: Schema.NonEmptyString,
	effort: Schema.optionalKey(id),
	options: Schema.Record(Schema.String, Schema.Union([Schema.String, Schema.Boolean, Schema.Finite])),
	effective: Schema.Array(id),
	policyRev: serial,
	evidence: id,
	generation: serial,
});
export const ExecutionIdentity = Schema.Struct({
	v: Schema.Literal(2),
	environment: EnvironmentId,
	project: id,
	thread: ThreadId,
	task: TaskId,
	attempt: AttemptId,
	run: RunId,
	grant: GrantId,
});
export class DecisionError extends Schema.TaggedError<DecisionError>()("DecisionError", {
	code: Schema.Literals([
		"ProtocolMismatch",
		"WrongEnvironment",
		"NotFound",
		"KeyConflict",
		"RevisionConflict",
		"Fenced",
		"Busy",
		"Storage",
	]),
}) {}
export const Protocol = Schema.Struct({
	version: Schema.Literal(2),
	environment: EnvironmentId,
	features: Schema.Array(Schema.String),
});
const scope = { version: serial, environment: EnvironmentId, projectId: id };
const label = Schema.NullOr(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(160)));
export const LabelCommand = Schema.Struct({ ...scope, requestId: id, expectedRevision: serial, label });
export const Receipt = Schema.Struct({
	commandId: CommandId,
	effectId: id,
	revision: serial,
	cursor: serial,
	state: Schema.Literals(["accepted", "applied", "uncertain"]),
});
export const Projection = Schema.Struct({
	revision: serial,
	watermark: serial,
	label,
	pending: serial,
	uncertain: serial,
});
export const DecisionRpcs = RpcGroup.make(
	Rpc.make("orchestrationProtocol", { payload: { version: serial }, success: Protocol, error: DecisionError }),
	Rpc.make("setProjectLabel", { payload: LabelCommand, success: Receipt, error: DecisionError }),
	Rpc.make("decisionReceipt", { payload: { ...scope, requestId: id }, success: Receipt, error: DecisionError }),
	Rpc.make("decisionProjection", { payload: scope, success: Projection, error: DecisionError }),
);

// Control-plane schemas only. No provider, grant or recovery mutations are advertised yet.
export const Target = Schema.Struct({
	environment: Schema.optionalKey(EnvironmentId),
	project: Schema.optionalKey(id),
	driver: Schema.optionalKey(id),
	providerInstanceId: Schema.optionalKey(ProviderInstanceId),
	account: Schema.optionalKey(id),
	billing: Schema.optionalKey(billing),
	model: Schema.optionalKey(Schema.NonEmptyString),
	effort: Schema.optionalKey(id),
	options: Schema.optionalKey(Binding.fields.options),
});
export const ProjectRule = Schema.Struct({
	project: id,
	providerInstanceId: ProviderInstanceId,
	enabled: Schema.Literals(["inherit", "enable", "disable"]),
	preferred: Schema.optionalKey(Target),
	revision: serial,
});
export const Machine = Schema.Struct({
	environment: EnvironmentId,
	kind: Schema.Literals(["local", "peer", "cloud"]),
	keyFingerprint: id,
	protocol: serial,
	capabilities: Schema.Array(id),
	revision: serial,
	seenAt: serial,
});
export const Probe = Schema.Struct({
	providerInstanceId: ProviderInstanceId,
	configRev: serial,
	authEpoch: serial,
	auth: Schema.Literals(["ready", "missing", "expired", "unknown"]),
	health: Schema.Literals(["ready", "degraded", "offline", "cooling", "unsupported"]),
	usage: Schema.Literals(["available", "limited", "unknown"]),
	resetAt: Schema.optionalKey(serial),
	models: Schema.Array(Schema.Struct({ model: Schema.NonEmptyString, efforts: Schema.Array(id), optionSchemaRef: id })),
	workspace: WorkspaceCapabilities,
	capabilities: Schema.Array(id),
	nativeSessionVersion: Schema.optionalKey(id),
	evidence: id,
	observedAt: serial,
	expires: serial,
});
export const ControlPolicy = Schema.Struct({
	v: Schema.Literal(2),
	requestId: id,
	expectedRevision: serial,
	environment: EnvironmentId,
	input: Schema.Union([
		Schema.Struct({ kind: Schema.Literal("globalRecovery"), autoResume: Schema.Boolean }),
		Schema.Struct({
			kind: Schema.Literal("threadRecovery"),
			thread: ThreadId,
			override: Schema.Literals(["inherit", "on", "off"]),
		}),
		Schema.Struct({ kind: Schema.Literal("projectProvider"), rule: ProjectRule }),
		Schema.Struct({
			kind: Schema.Literal("execution"),
			project: Schema.optionalKey(id),
			spendGrants: Schema.Array(GrantId),
		}),
	]),
});
export const LaunchKey = Schema.Struct({
	origin: EnvironmentId,
	operation: CommandId,
	attemptId: AttemptId,
	bindingRef: id,
	policyRevision: serial,
	digest: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/)),
});
