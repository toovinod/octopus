import { Schema } from "effect";

// The fields Octopus reads from Agent SDK messages. Extra fields are ignored, and the last
// member of each union catches kinds Octopus does not use yet.

const Other = Schema.Struct({ type: Schema.String });

const StreamEvent = Schema.Union([
	Schema.Struct({
		type: Schema.Literal("message_start"),
		message: Schema.Struct({ id: Schema.String }),
	}),
	Schema.Struct({
		type: Schema.Literal("content_block_delta"),
		index: Schema.Number,
		delta: Schema.Union([
			Schema.Struct({
				type: Schema.Literal("text_delta"),
				text: Schema.String,
			}),
			Schema.Struct({
				type: Schema.Literal("thinking_delta"),
				thinking: Schema.String,
			}),
			Other,
		]),
	}),
	Other,
]);

const AssistantBlock = Schema.Union([
	Schema.Struct({ type: Schema.Literal("text"), text: Schema.String }),
	Schema.Struct({ type: Schema.Literal("thinking"), thinking: Schema.String }),
	Schema.Struct({
		type: Schema.Literal("tool_use"),
		id: Schema.String,
		name: Schema.String,
		input: Schema.Unknown,
	}),
	Other,
]);

const ToolResultContent = Schema.Union([
	Schema.String,
	Schema.Array(Schema.Union([Schema.Struct({ type: Schema.Literal("text"), text: Schema.String }), Other])),
]);

const UserBlock = Schema.Union([
	Schema.Struct({
		type: Schema.Literal("tool_result"),
		tool_use_id: Schema.String,
		content: Schema.optionalKey(ToolResultContent),
		is_error: Schema.optionalKey(Schema.Boolean),
	}),
	Other,
]);

const parentToolUseId = Schema.NullOr(Schema.String);

const tokenCount = Schema.optionalKey(Schema.NullOr(Schema.Int));

const Usage = Schema.Struct({
	input_tokens: Schema.Int,
	output_tokens: Schema.Int,
	cache_creation_input_tokens: tokenCount,
	cache_read_input_tokens: tokenCount,
});

export const ClaudeMessage = Schema.Union([
	Schema.Struct({
		type: Schema.Literal("system"),
		subtype: Schema.Literal("init"),
		session_id: Schema.String,
	}),
	// Claude reports its permission mode when it changes it, for example after the user approves a plan.
	Schema.Struct({
		type: Schema.Literal("system"),
		subtype: Schema.Literal("status"),
		permissionMode: Schema.optionalKey(Schema.String),
	}),
	Schema.Struct({
		type: Schema.Literal("stream_event"),
		parent_tool_use_id: parentToolUseId,
		event: StreamEvent,
	}),
	Schema.Struct({
		type: Schema.Literal("assistant"),
		parent_tool_use_id: parentToolUseId,
		// The SDK's reason when the API call failed, such as "authentication_failed".
		error: Schema.optionalKey(Schema.String),
		message: Schema.Struct({
			id: Schema.String,
			model: Schema.optionalKey(Schema.String),
			content: Schema.Array(AssistantBlock),
			usage: Schema.optionalKey(Usage),
		}),
	}),
	Schema.Struct({
		type: Schema.Literal("user"),
		parent_tool_use_id: parentToolUseId,
		message: Schema.Struct({
			content: Schema.Union([Schema.String, Schema.Array(UserBlock)]),
		}),
	}),
	Schema.Struct({
		type: Schema.Literal("result"),
		subtype: Schema.String,
		uuid: Schema.String,
		is_error: Schema.optionalKey(Schema.Boolean),
		result: Schema.optionalKey(Schema.String),
		errors: Schema.optionalKey(Schema.Array(Schema.String)),
		// The uuid of the message whose turn this result ends.
		user_message_uuid: Schema.optionalKey(Schema.String),
		user_message_uuids: Schema.optionalKey(Schema.Array(Schema.String)),
		modelUsage: Schema.optionalKey(Schema.Record(Schema.String, Schema.Struct({ contextWindow: Schema.Int }))),
	}),
	Schema.Struct({
		type: Schema.Literal("rate_limit_event"),
		rate_limit_info: Schema.Struct({
			status: Schema.Literals(["allowed", "allowed_warning", "rejected"]),
			resetsAt: Schema.optionalKey(Schema.Number),
			rateLimitType: Schema.optionalKey(Schema.String),
			utilization: Schema.optionalKey(Schema.Number),
		}),
	}),
	Other,
]);
export type ClaudeMessage = typeof ClaudeMessage.Type;

export const BashInput = Schema.Struct({ command: Schema.String });
export const FileInput = Schema.Union([
	Schema.Struct({ file_path: Schema.String }),
	Schema.Struct({ notebook_path: Schema.String }),
]);

export const ClaudeAuthStatus = Schema.Struct({
	subscriptionType: Schema.optionalKey(Schema.NullOr(Schema.String)),
	loggedIn: Schema.Boolean,
	authMethod: Schema.optionalKey(Schema.String),
	apiKeySource: Schema.optionalKey(Schema.NullOr(Schema.String)),
	email: Schema.optionalKey(Schema.NullOr(Schema.String)),
});
