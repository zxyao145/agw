using System.Net;

namespace Agw.Shared.Exceptions;

public static class ErrorCodes
{
    public static readonly ErrorCode ConfigurationTransferChanged = new(
        409_0042,
        "Configuration changed. Review the updated preview before continuing.",
        HttpStatusCode.Conflict
    );
    public static readonly ErrorCode EventSourceNameConflict = new(
        409_0035,
        "Event source name is already used.",
        HttpStatusCode.Conflict
    );
    public static readonly ErrorCode ExtensionPayloadTooLarge = new(
        413_0003,
        "Extension request body is too large.",
        HttpStatusCode.RequestEntityTooLarge
    );
    public static readonly ErrorCode EventSourceManaged = new(
        409_0034,
        "Event source is managed by a Job.",
        HttpStatusCode.Conflict
    );
    public static readonly ErrorCode EventSubscriptionModificationConflict = new(
        409_0033,
        "Event subscription changed concurrently.",
        HttpStatusCode.Conflict
    );
    public static readonly ErrorCode EventSourceModificationConflict = new(
        409_0032,
        "Event source changed concurrently.",
        HttpStatusCode.Conflict
    );
    public static readonly ErrorCode EventSourceNotFound = new(
        404_0014,
        "Event source was not found.",
        HttpStatusCode.NotFound
    );
    public static readonly ErrorCode EventSubscriptionNotFound = new(
        404_0015,
        "Event subscription was not found.",
        HttpStatusCode.NotFound
    );
    public static readonly ErrorCode EventDeliveryNotFound = new(
        404_0016,
        "Event delivery was not found.",
        HttpStatusCode.NotFound
    );
    public static readonly ErrorCode NotificationNotFound = new(
        404_0017,
        "Notification was not found.",
        HttpStatusCode.NotFound
    );
    public static readonly ErrorCode EventSubscriptionManaged = new(
        409_0030,
        "Event subscription is managed by an extension.",
        HttpStatusCode.Conflict
    );
    public static readonly ErrorCode NotificationQuestionAlreadyAnswered = new(
        409_0031,
        "Question was already answered.",
        HttpStatusCode.Conflict
    );
    public static readonly ErrorCode WebhookAuthenticationFailed = new(
        401_0006,
        "Webhook authentication failed.",
        HttpStatusCode.Unauthorized
    );
    public static readonly ErrorCode EventPublishTypeDenied = new(
        403_0009,
        "Event type is not permitted for this publisher.",
        HttpStatusCode.Forbidden
    );
    public static readonly ErrorCode EventTypeReserved = new(
        403_0010,
        "Event type is reserved for the host.",
        HttpStatusCode.Forbidden
    );
    public static readonly ErrorCode NotificationAnswerForbidden = new(
        403_0011,
        "Notification answer is not permitted.",
        HttpStatusCode.Forbidden
    );
    public static readonly ErrorCode EventPollFailed = new(
        502_0007,
        "Event source poll failed.",
        HttpStatusCode.BadGateway
    );
    public static readonly ErrorCode EventTransportUnavailable = new(
        503_0004,
        "Event transport is unavailable.",
        HttpStatusCode.ServiceUnavailable
    );
    public static readonly ErrorCode ExecutionTraceUnavailable = new(
        503_0005,
        "The execution trace is unavailable.",
        HttpStatusCode.ServiceUnavailable
    );
    public static readonly ErrorCode BackgroundToolPolicyUnsupported = new(
        400_0078,
        "Execution target does not support the requested tool policy.",
        HttpStatusCode.BadRequest
    );
    public static readonly ErrorCode EventPayloadTooLarge = new(
        413_0002,
        "Event payload is too large.",
        HttpStatusCode.RequestEntityTooLarge
    );
    public static readonly ErrorCode ExtensionPackageInvalid = new(
        400_0077,
        "Extension package is invalid.",
        HttpStatusCode.BadRequest
    );
    public static readonly ErrorCode ExtensionNotFound = new(
        404_0013,
        "Extension was not found.",
        HttpStatusCode.NotFound
    );
    public static readonly ErrorCode ExtensionVersionMismatch = new(
        409_0027,
        "Extension release does not match the active release.",
        HttpStatusCode.Conflict
    );
    public static readonly ErrorCode ExtensionDrainTimeout = new(
        409_0028,
        "Extension work did not finish before the deadline.",
        HttpStatusCode.Conflict
    );
    public static readonly ErrorCode ExtensionOperationConflict = new(
        409_0029,
        "Extension operation conflicts with the current state.",
        HttpStatusCode.Conflict
    );
    public static readonly ErrorCode ExtensionMigrationFailed = new(
        500_0030,
        "Extension database migration failed.",
        HttpStatusCode.InternalServerError
    );
    public static readonly ErrorCode ExtensionUnloadFailed = new(
        500_0031,
        "Extension unload could not be confirmed.",
        HttpStatusCode.InternalServerError
    );
    public static readonly ErrorCode ExtensionLoadFailed = new(
        500_0032,
        "Extension could not be loaded.",
        HttpStatusCode.InternalServerError
    );
    public static readonly ErrorCode ExtensionPackageCorrupted = new(
        500_0033,
        "Cached extension package is corrupted.",
        HttpStatusCode.InternalServerError
    );
    public static readonly ErrorCode ExtensionUnavailable = new(
        503_0003,
        "Extension is unavailable.",
        HttpStatusCode.ServiceUnavailable
    );
    public static readonly ErrorCode InvalidParam = new(400_0001, "Invalid params.", HttpStatusCode.BadRequest);
    public static readonly ErrorCode TaskIdMismatch = new(400_0002, "Task id mismatch.", HttpStatusCode.BadRequest);
    public static readonly ErrorCode A2ATaskIdMustBeGuid = new(
        400_0003,
        "A2A task id must be a GUID string.",
        HttpStatusCode.BadRequest
    );
    public static readonly ErrorCode GitAddressRequired = new(
        400_0005,
        "gitAddress is required.",
        HttpStatusCode.BadRequest
    );
    public static readonly ErrorCode UsernameRequired = new(
        400_0006,
        "username is required.",
        HttpStatusCode.BadRequest
    );
    public static readonly ErrorCode TokenRequired = new(400_0007, "token is required.", HttpStatusCode.BadRequest);
    public static readonly ErrorCode HttpsGitAddressRequired = new(
        400_0008,
        "Only HTTPS git addresses are supported.",
        HttpStatusCode.BadRequest
    );
    public static readonly ErrorCode FilePathRequired = new(
        400_0009,
        "File path is required.",
        HttpStatusCode.BadRequest
    );
    public static readonly ErrorCode DirectoryRequired = new(
        400_0010,
        "Directory is required.",
        HttpStatusCode.BadRequest
    );
    public static readonly ErrorCode CannotDivideByZero = new(
        400_0011,
        "Cannot divide by zero.",
        HttpStatusCode.BadRequest
    );
    public static readonly ErrorCode SkillNameRequired = new(
        400_0012,
        "Skill name is required.",
        HttpStatusCode.BadRequest
    );
    public static readonly ErrorCode SkillNameTooLong = new(
        400_0013,
        "Skill name is too long.",
        HttpStatusCode.BadRequest
    );
    public static readonly ErrorCode SkillNameInvalidFormat = new(
        400_0014,
        "Skill name format is invalid.",
        HttpStatusCode.BadRequest
    );
    public static readonly ErrorCode SkillDescriptionRequired = new(
        400_0015,
        "Skill description is required.",
        HttpStatusCode.BadRequest
    );
    public static readonly ErrorCode SkillDescriptionTooLong = new(
        400_0016,
        "Skill description is too long.",
        HttpStatusCode.BadRequest
    );
    public static readonly ErrorCode SkillArchiveCannotBeEmpty = new(
        400_0017,
        "Skill archive cannot be empty.",
        HttpStatusCode.BadRequest
    );
    public static readonly ErrorCode SkillArchiveMustBeZip = new(
        400_0018,
        "Skill archive must be a .zip file.",
        HttpStatusCode.BadRequest
    );
    public static readonly ErrorCode SkillArchiveMissingSkillMarkdown = new(
        400_0019,
        "Skill archive must contain SKILL.md.",
        HttpStatusCode.BadRequest
    );
    public static readonly ErrorCode SkillArchiveContainsInvalidPaths = new(
        400_0020,
        "Skill archive contains invalid paths.",
        HttpStatusCode.BadRequest
    );
    public static readonly ErrorCode SkillMarkdownMissingFrontmatter = new(
        400_0021,
        "SKILL.md must start with YAML frontmatter.",
        HttpStatusCode.BadRequest
    );
    public static readonly ErrorCode SkillMarkdownIncompleteFrontmatter = new(
        400_0022,
        "SKILL.md frontmatter is incomplete.",
        HttpStatusCode.BadRequest
    );
    public static readonly ErrorCode InvalidSkillDirectoryPath = new(
        400_0023,
        "Invalid skill directory path.",
        HttpStatusCode.BadRequest
    );
    public static readonly ErrorCode MethodMustBeStatic = new(
        400_0024,
        "Method must be static.",
        HttpStatusCode.BadRequest
    );
    public static readonly ErrorCode InvalidPageSize = new(400_0025, "Invalid page size.", HttpStatusCode.BadRequest);
    public static readonly ErrorCode InvalidHistoryLength = new(
        400_0026,
        "Invalid history length.",
        HttpStatusCode.BadRequest
    );
    public static readonly ErrorCode MessagePartsCannotBeEmpty = new(
        400_0027,
        "Message parts cannot be empty.",
        HttpStatusCode.BadRequest
    );
    public static readonly ErrorCode InvalidDataUriFormat = new(
        400_0028,
        "Invalid data URI format.",
        HttpStatusCode.BadRequest
    );
    public static readonly ErrorCode MediaTypeRequired = new(
        400_0029,
        "Media type is required.",
        HttpStatusCode.BadRequest
    );
    public static readonly ErrorCode InvalidMediaType = new(
        400_0030,
        "Media type is invalid.",
        HttpStatusCode.BadRequest
    );
    public static readonly ErrorCode UriMustBeDataUri = new(
        400_0031,
        "URI must be a data URI.",
        HttpStatusCode.BadRequest
    );
    public static readonly ErrorCode MagenticRequiresAtLeastTwoAgents = new(
        400_0034,
        "Magentic pattern requires at least two agents.",
        HttpStatusCode.BadRequest
    );
    public static readonly ErrorCode SystemAgentRequiresModelProvider = new(
        400_0035,
        "System agents must have a model provider.",
        HttpStatusCode.BadRequest
    );
    public static readonly ErrorCode McpStdioCommandRequired = new(
        400_0037,
        "MCP stdio transport requires a command.",
        HttpStatusCode.BadRequest
    );
    public static readonly ErrorCode McpHttpUrlRequired = new(
        400_0038,
        "MCP HTTP/SSE transport requires a URL.",
        HttpStatusCode.BadRequest
    );
    public static readonly ErrorCode NoChangesToMake = new(400_0039, "No changes to make.", HttpStatusCode.BadRequest);
    public static readonly ErrorCode FileAlreadyExists = new(
        400_0040,
        "File already exists.",
        HttpStatusCode.BadRequest
    );
    public static readonly ErrorCode MultipleMatches = new(
        400_0041,
        "Multiple matches found.",
        HttpStatusCode.BadRequest
    );
    public static readonly ErrorCode CommandRequired = new(400_0042, "Command is required.", HttpStatusCode.BadRequest);
    public static readonly ErrorCode CommandExecutionFailed = new(
        400_0043,
        "Command execution failed.",
        HttpStatusCode.BadRequest
    );
    public static readonly ErrorCode CommandTimeout = new(400_0044, "Command timed out.", HttpStatusCode.BadRequest);
    public static readonly ErrorCode PatternRequired = new(400_0045, "Pattern is required.", HttpStatusCode.BadRequest);
    public static readonly ErrorCode OffsetOutOfRange = new(
        400_0046,
        "Offset is out of range.",
        HttpStatusCode.BadRequest
    );
    public static readonly ErrorCode InvalidPattern = new(400_0047, "Invalid pattern.", HttpStatusCode.BadRequest);
    public static readonly ErrorCode UrlRequired = new(400_0048, "URL is required.", HttpStatusCode.BadRequest);
    public static readonly ErrorCode InvalidUrl = new(400_0049, "Invalid URL.", HttpStatusCode.BadRequest);
    public static readonly ErrorCode FetchFailed = new(400_0050, "Failed to fetch content.", HttpStatusCode.BadRequest);
    public static readonly ErrorCode QueryRequired = new(400_0051, "Query is required.", HttpStatusCode.BadRequest);
    public static readonly ErrorCode InvalidParameters = new(
        400_0052,
        "Invalid parameters.",
        HttpStatusCode.BadRequest
    );
    public static readonly ErrorCode UnsupportedDatabaseProvider = new(
        400_0053,
        "Database provider is not supported.",
        HttpStatusCode.BadRequest
    );
    public static readonly ErrorCode UnsupportedDistributedLockProvider = new(
        400_0054,
        "Distributed lock provider is not supported.",
        HttpStatusCode.BadRequest
    );
    public static readonly ErrorCode InvalidAgentExtraSettings = new(
        400_0055,
        "Agent extra settings must be a JSON object.",
        HttpStatusCode.BadRequest
    );
    public static readonly ErrorCode InvalidAgentEnvironmentVariableName = new(
        400_0056,
        "Agent environment variable names must be unique after trimming, non-empty, and cannot contain '=' or null characters.",
        HttpStatusCode.BadRequest
    );
    public static readonly ErrorCode InvalidProjectEnvironmentVariableName = new(
        400_0057,
        "Project environment variable names must be unique after trimming, non-empty, and cannot contain '=' or null characters.",
        HttpStatusCode.BadRequest
    );
    public static readonly ErrorCode IntegrationDefinitionNotFound = new(
        400_0058,
        "The requested integration definition was not found.",
        HttpStatusCode.BadRequest
    );
    public static readonly ErrorCode IntegrationConfigurationInvalid = new(
        400_0059,
        "Integration configuration is invalid.",
        HttpStatusCode.BadRequest
    );
    public static readonly ErrorCode IntegrationSecretMutationInvalid = new(
        400_0060,
        "Integration secret update is invalid.",
        HttpStatusCode.BadRequest
    );
    public static readonly ErrorCode IntegrationAliasInvalid = new(
        400_0061,
        "Integration alias must use lowercase kebab-case.",
        HttpStatusCode.BadRequest
    );
    public static readonly ErrorCode OAuthReturnPathInvalid = new(
        400_0062,
        "OAuth return path must be a local absolute path.",
        HttpStatusCode.BadRequest
    );
    public static readonly ErrorCode IntegrationToolNameInvalid = new(
        400_0063,
        "Integration capability tool name is invalid.",
        HttpStatusCode.BadRequest
    );
    public static readonly ErrorCode GitHubRepositoryInvalid = new(
        400_0064,
        "The GitHub repository owner or name is invalid.",
        HttpStatusCode.BadRequest
    );
    public static readonly ErrorCode GitHubClonePathInvalid = new(
        400_0065,
        "The clone destination must be a relative path inside the project workspace.",
        HttpStatusCode.BadRequest
    );
    public static readonly ErrorCode ProviderModelDiscoveryApiKeyRequired = new(
        400_0066,
        "An API key is required to discover provider models.",
        HttpStatusCode.BadRequest
    );
    public static readonly ErrorCode SkillKindInvalid = new(
        400_0067,
        "Skill kind is invalid.",
        HttpStatusCode.BadRequest
    );
    public static readonly ErrorCode RemoteSkillUrlRequired = new(
        400_0068,
        "Remote skill URL is required.",
        HttpStatusCode.BadRequest
    );
    public static readonly ErrorCode RemoteSkillUrlInvalid = new(
        400_0069,
        "Remote skill URL must be an absolute HTTP or HTTPS URL no longer than 2048 characters.",
        HttpStatusCode.BadRequest
    );
    public static readonly ErrorCode RemoteSkillArchiveNotAllowed = new(
        400_0070,
        "Remote skills cannot include an archive.",
        HttpStatusCode.BadRequest
    );
    public static readonly ErrorCode InvalidSetupConfiguration = new(
        400_0071,
        "Setup configuration is invalid.",
        HttpStatusCode.BadRequest
    );
    public static readonly ErrorCode UserMemoryNameRequired = new(
        400_0072,
        "User memory name is required.",
        HttpStatusCode.BadRequest
    );
    public static readonly ErrorCode UserMemoryNameTooLong = new(
        400_0073,
        "User memory name is too long.",
        HttpStatusCode.BadRequest
    );
    public static readonly ErrorCode UserMemoryDescriptionTooLong = new(
        400_0074,
        "User memory description is too long.",
        HttpStatusCode.BadRequest
    );
    public static readonly ErrorCode UserMemoryContentRequired = new(
        400_0075,
        "User memory content is required.",
        HttpStatusCode.BadRequest
    );
    public static readonly ErrorCode SteerNotSupported = new(
        400_0079,
        "The execution target does not support steering a running turn.",
        HttpStatusCode.BadRequest
    );
    public static readonly ErrorCode AgentflowDefinitionInvalid = new(
        400_0080,
        "The Agentflow definition has problems.",
        HttpStatusCode.BadRequest
    );
    public static readonly ErrorCode SkillSourceDigestInvalid = new(
        400_0081,
        "Skill source digest must be \"sha256:\" followed by 64 lowercase hexadecimal characters.",
        HttpStatusCode.BadRequest
    );
    public static readonly ErrorCode SkillSourceDigestRequiresArchive = new(
        400_0082,
        "A skill source digest requires an uploaded archive.",
        HttpStatusCode.BadRequest
    );

    public static readonly ErrorCode GitHubOAuthTokenNotFound = new(
        401_0001,
        "GitHub OAuth token was not found.",
        HttpStatusCode.Unauthorized
    );
    public static readonly ErrorCode AuthenticationRequired = new(
        401_0003,
        "Authentication is required.",
        HttpStatusCode.Unauthorized
    );
    public static readonly ErrorCode InvalidAdminCredentials = new(
        401_0004,
        "Invalid administrator credentials.",
        HttpStatusCode.Unauthorized
    );

    public static readonly ErrorCode DesktopLoginInvalid = new(
        401_0005,
        "Desktop login request is invalid or expired.",
        HttpStatusCode.Unauthorized
    );

    public static readonly ErrorCode InteractiveAdminRequired = new(
        403_0002,
        "An interactive administrator session is required.",
        HttpStatusCode.Forbidden
    );
    public static readonly ErrorCode PlanModeToolNotAllowed = new(
        403_0003,
        "Tool is not available in plan mode.",
        HttpStatusCode.Forbidden
    );
    public static readonly ErrorCode AdministratorRequired = new(
        403_0004,
        "Administrator access is required.",
        HttpStatusCode.Forbidden
    );
    public static readonly ErrorCode FilePathOutsideRoot = new(
        403_0005,
        "Path is outside the allowed root directory.",
        HttpStatusCode.Forbidden
    );
    public static readonly ErrorCode ShellFileAccessNotAllowed = new(
        403_0006,
        "Shell commands must not read, list, search, write, edit or delete files; use the file access tools.",
        HttpStatusCode.Forbidden
    );
    public static readonly ErrorCode FileNotWritable = new(
        403_0007,
        "File is read-only or not writable.",
        HttpStatusCode.Forbidden
    );
    public static readonly ErrorCode ConversationReadOnly = new(
        403_0008,
        "The conversation is read-only for this extension.",
        HttpStatusCode.Forbidden
    );

    public static readonly ErrorCode FileNotFound = new(404_0001, "File was not found.", HttpStatusCode.NotFound);
    public static readonly ErrorCode DirectoryNotFound = new(
        404_0002,
        "Directory was not found.",
        HttpStatusCode.NotFound
    );
    public static readonly ErrorCode JobNotFound = new(404_0003, "Job was not found.", HttpStatusCode.NotFound);
    public static readonly ErrorCode A2ATaskNotFound = new(
        404_0004,
        "A2A task was not found.",
        HttpStatusCode.NotFound
    );
    public static readonly ErrorCode A2AExtendedAgentCardNotConfigured = new(
        404_0005,
        "Extended agent card is not configured.",
        HttpStatusCode.NotFound
    );
    public static readonly ErrorCode AgentNotFound = new(404_0006, "Agent was not found.", HttpStatusCode.NotFound);
    public static readonly ErrorCode ResourceNotFound = new(
        404_0007,
        "Resource was not found.",
        HttpStatusCode.NotFound
    );
    public static readonly ErrorCode ApiTokenNotFound = new(
        404_0008,
        "API token was not found.",
        HttpStatusCode.NotFound
    );
    public static readonly ErrorCode ConnectionNotFound = new(
        404_0009,
        "Integration was not found.",
        HttpStatusCode.NotFound
    );
    public static readonly ErrorCode GitHubProjectWorkspaceNotFound = new(
        404_0010,
        "The project workspace was not found.",
        HttpStatusCode.NotFound
    );
    public static readonly ErrorCode DurableExecutionNotFound = new(
        404_0011,
        "Durable execution was not found.",
        HttpStatusCode.NotFound
    );
    public static readonly ErrorCode HumanInteractionNotFound = new(
        404_0012,
        "Human interaction request was not found.",
        HttpStatusCode.NotFound
    );
    public static readonly ErrorCode AgentflowRevisionNotFound = new(
        404_0018,
        "Agentflow revision was not found.",
        HttpStatusCode.NotFound
    );

    public static readonly ErrorCode SkillAlreadyExists = new(
        409_0001,
        "Skill already exists.",
        HttpStatusCode.Conflict
    );
    public static readonly ErrorCode A2ATaskIdAlreadyUsed = new(
        409_0002,
        "Task id is already used by a non-A2A task.",
        HttpStatusCode.Conflict
    );
    public static readonly ErrorCode SkillNameUpdateRequiresArchive = new(
        409_0003,
        "Updating skill name requires uploading a new archive.",
        HttpStatusCode.Conflict
    );
    public static readonly ErrorCode A2ATaskNotCancelable = new(
        409_0004,
        "Task is not cancelable.",
        HttpStatusCode.Conflict
    );
    public static readonly ErrorCode A2ATerminalTaskCannotAcceptMessages = new(
        409_0005,
        "Task is in a terminal state and cannot accept messages.",
        HttpStatusCode.Conflict
    );
    public static readonly ErrorCode A2ATerminalTaskCannotBeSubscribed = new(
        409_0006,
        "Task is in a terminal state and cannot be subscribed to.",
        HttpStatusCode.Conflict
    );
    public static readonly ErrorCode ApiTokenNameAlreadyExists = new(
        409_0007,
        "An API token with this name already exists.",
        HttpStatusCode.Conflict
    );
    public static readonly ErrorCode ConnectionAliasAlreadyExists = new(
        409_0008,
        "Integration alias already exists.",
        HttpStatusCode.Conflict
    );
    public static readonly ErrorCode ConnectionAliasImmutable = new(
        409_0009,
        "Integration alias cannot be changed.",
        HttpStatusCode.Conflict
    );
    public static readonly ErrorCode IntegrationToolNameConflict = new(
        409_0010,
        "Integration capability tool name conflicts with another source.",
        HttpStatusCode.Conflict
    );
    public static readonly ErrorCode ModelProviderInUse = new(
        409_0011,
        "The model provider is currently in use.",
        HttpStatusCode.Conflict
    );
    public static readonly ErrorCode BuiltInSkillImmutable = new(
        409_0012,
        "Built-in skills cannot be updated or deleted.",
        HttpStatusCode.Conflict
    );
    public static readonly ErrorCode RemoteSkillIdentityChanged = new(
        409_0013,
        "Remote skill name no longer matches the configured skill.",
        HttpStatusCode.Conflict
    );
    public static readonly ErrorCode DurableExecutionConflict = new(
        409_0014,
        "Durable execution conflicts with an existing request.",
        HttpStatusCode.Conflict
    );
    public static readonly ErrorCode LegacyApiTokenConflict = new(
        409_0015,
        "API token conflicts with its legacy server-state record.",
        HttpStatusCode.Conflict
    );
    public static readonly ErrorCode UserMemoryNameAlreadyExists = new(
        409_0016,
        "A user memory with this name already exists.",
        HttpStatusCode.Conflict
    );
    public static readonly ErrorCode ConversationSessionConflict = new(
        409_0019,
        "Conversation state changed or execution is active. Retry after the execution completes.",
        HttpStatusCode.Conflict
    );

    public static readonly ErrorCode AgentInUse = new(
        409_0018,
        "Agent is referenced by an Agentflow or Job.",
        HttpStatusCode.Conflict
    );

    public static readonly ErrorCode QuickPromptConflict = new(
        409_0020,
        "Quick prompts changed. Reload and try again.",
        HttpStatusCode.Conflict
    );
    public static readonly ErrorCode ExecutionBusy = new(
        409_0021,
        "The previous execution is currently in progress, please wait and execute again.",
        HttpStatusCode.Conflict
    );
    public static readonly ErrorCode JobModificationConflict = new(
        409_0022,
        "Job changed while the operation was in progress. Reload and try again.",
        HttpStatusCode.Conflict
    );
    public static readonly ErrorCode DirectoryNotEmpty = new(
        409_0023,
        "Directory is not empty.",
        HttpStatusCode.Conflict
    );
    public static readonly ErrorCode FileChanged = new(
        409_0024,
        "File changed since it was read. Reload it and try again.",
        HttpStatusCode.Conflict
    );
    public static readonly ErrorCode RepositoryStateConflict = new(
        409_0025,
        "The repository state does not allow this operation.",
        HttpStatusCode.Conflict
    );
    public static readonly ErrorCode RepositoryMergeConflict = new(
        409_0026,
        "The changes conflict. Nothing was changed.",
        HttpStatusCode.Conflict
    );
    public static readonly ErrorCode SteerNoActiveTurn = new(
        409_0036,
        "The turn to steer is not running.",
        HttpStatusCode.Conflict
    );
    public static readonly ErrorCode SteerLimitExceeded = new(
        409_0037,
        "Too many steering messages are waiting for delivery. Wait for them to be delivered and try again.",
        HttpStatusCode.Conflict
    );
    public static readonly ErrorCode AgentflowRevisionConflict = new(
        409_0038,
        "The Agentflow was saved from another revision.",
        HttpStatusCode.Conflict
    );
    public static readonly ErrorCode AgentflowNotPublished = new(
        409_0039,
        "The Agentflow has no published revision.",
        HttpStatusCode.Conflict
    );
    public static readonly ErrorCode AgentflowInUse = new(
        409_0040,
        "The Agentflow revision is referenced by an active execution or a resumable checkpoint.",
        HttpStatusCode.Conflict
    );
    public static readonly ErrorCode ProjectInstructionsReviewRequired = new(
        409_0041,
        "File operation not executed. Review the newly loaded AGENTS.md instructions before retrying.",
        HttpStatusCode.Conflict
    );

    public static readonly ErrorCode FileTooLarge = new(
        413_0001,
        "File exceeds the 100 MiB transfer limit.",
        HttpStatusCode.RequestEntityTooLarge
    );

    public static readonly ErrorCode TooManyAuthenticationAttempts = new(
        429_0001,
        "Too many authentication attempts.",
        HttpStatusCode.TooManyRequests
    );

    public static readonly ErrorCode A2ASubscriptionLimitExceeded = new(
        429_0002,
        "A2A subscription capacity exceeded. Read the current task and subscribe again.",
        HttpStatusCode.TooManyRequests
    );

    public static readonly ErrorCode CannotCreateInstance = new(
        500_0001,
        "Cannot create instance.",
        HttpStatusCode.InternalServerError
    );
    public static readonly ErrorCode A2ATaskSnapshotCloneFailed = new(
        500_0002,
        "Failed to clone A2A task snapshot.",
        HttpStatusCode.InternalServerError
    );
    public static readonly ErrorCode LoggerFactoryNotSet = new(
        500_0003,
        "LoggerFactory is not set.",
        HttpStatusCode.InternalServerError
    );
    public static readonly ErrorCode ServiceProviderNotSet = new(
        500_0004,
        "ServiceProvider is not set.",
        HttpStatusCode.InternalServerError
    );
    public static readonly ErrorCode AiAgentCreationFailed = new(
        500_0005,
        "AI agent could not be created for execution.",
        HttpStatusCode.InternalServerError
    );
    public static readonly ErrorCode AgentReturnedNoResult = new(
        500_0006,
        "Agent returned no result.",
        HttpStatusCode.InternalServerError
    );
    public static readonly ErrorCode UnableToCreateAgentSession = new(
        500_0007,
        "Unable to create agent session.",
        HttpStatusCode.InternalServerError
    );
    public static readonly ErrorCode A2ANoSubscriberSet = new(
        500_0008,
        "A2A subscriber set was not found.",
        HttpStatusCode.InternalServerError
    );
    public static readonly ErrorCode A2AInvalidAgentResponse = new(
        500_0009,
        "Invalid agent response.",
        HttpStatusCode.InternalServerError
    );
    public static readonly ErrorCode TaskCreationFailed = new(
        500_0010,
        "Failed to create task.",
        HttpStatusCode.InternalServerError
    );
    public static readonly ErrorCode AgentExecutionFailed = new(
        500_0011,
        "Agent execution failed.",
        HttpStatusCode.InternalServerError
    );
    public static readonly ErrorCode TaskMarkSucceededFailed = new(
        500_0012,
        "Failed to mark task as succeeded.",
        HttpStatusCode.InternalServerError
    );
    public static readonly ErrorCode EnvironmentVariableNotSet = new(
        500_0013,
        "Required environment variable is not set.",
        HttpStatusCode.InternalServerError
    );
    public static readonly ErrorCode IntegrationCredentialUnavailable = new(
        500_0016,
        "Integration credential is unavailable.",
        HttpStatusCode.InternalServerError
    );
    public static readonly ErrorCode IntegrationDataInvalid = new(
        500_0017,
        "Stored integration data is invalid.",
        HttpStatusCode.InternalServerError
    );
    public static readonly ErrorCode IntegrationCapabilityResolutionFailed = new(
        500_0018,
        "Failed to resolve integration capabilities.",
        HttpStatusCode.InternalServerError
    );
    public static readonly ErrorCode IntegrationResourceDisposalFailed = new(
        500_0019,
        "Failed to release integration capability resources.",
        HttpStatusCode.InternalServerError
    );
    public static readonly ErrorCode IntegrationNativeProviderUnavailable = new(
        500_0020,
        "The integration native capability provider is unavailable.",
        HttpStatusCode.InternalServerError
    );
    public static readonly ErrorCode IntegrationMcpMaterializationFailed = new(
        500_0021,
        "Failed to materialize the integration MCP capability.",
        HttpStatusCode.InternalServerError
    );
    public static readonly ErrorCode GitHubCloneFailed = new(
        500_0022,
        "GitHub clone failed.",
        HttpStatusCode.InternalServerError
    );
    public static readonly ErrorCode EncryptedDataInvalid = new(
        500_0023,
        "Stored encrypted data is invalid.",
        HttpStatusCode.InternalServerError
    );
    public static readonly ErrorCode EncryptedModelInvalid = new(
        500_0024,
        "Encrypted entity model configuration is invalid.",
        HttpStatusCode.InternalServerError
    );
    public static readonly ErrorCode RemoteSkillConfigurationInvalid = new(
        500_0025,
        "Stored remote skill configuration is invalid.",
        HttpStatusCode.InternalServerError
    );
    public static readonly ErrorCode ToolExecutionFailed = new(
        500_0026,
        "Tool execution failed.",
        HttpStatusCode.InternalServerError
    );
    public static readonly ErrorCode FileOperationFailed = new(
        500_0027,
        "Failed to process file request.",
        HttpStatusCode.InternalServerError
    );
    public static readonly ErrorCode ExecutionContextMissing = new(
        500_0028,
        "The execution context is not available.",
        HttpStatusCode.InternalServerError
    );
    public static readonly ErrorCode ExecutionOwnerMismatch = new(
        500_0029,
        "The execution owner does not match the current user.",
        HttpStatusCode.InternalServerError
    );

    public static readonly ErrorCode AcpInstallFailed = new(
        500_0034,
        "The ACP agent installation failed.",
        HttpStatusCode.InternalServerError
    );
    public static readonly ErrorCode ShellLoginPathUnavailable = new(
        500_0035,
        "The login shell search path could not be read.",
        HttpStatusCode.InternalServerError
    );

    public static readonly ErrorCode UnsupportedTransportType = new(
        501_0001,
        "Transport type is not supported.",
        HttpStatusCode.NotImplemented
    );
    public static readonly ErrorCode UnsupportedAgentType = new(
        501_0002,
        "Agent type is not supported.",
        HttpStatusCode.NotImplemented
    );
    public static readonly ErrorCode UnsupportedProviderType = new(
        501_0004,
        "Provider type is not supported.",
        HttpStatusCode.NotImplemented
    );
    public static readonly ErrorCode MagenticNotSupported = new(
        501_0005,
        "Magentic is not supported.",
        HttpStatusCode.NotImplemented
    );
    public static readonly ErrorCode A2APushNotificationNotSupported = new(
        501_0006,
        "Push notifications are not supported.",
        HttpStatusCode.NotImplemented
    );
    public static readonly ErrorCode A2AUnsupportedOperation = new(
        501_0007,
        "A2A operation is not supported.",
        HttpStatusCode.NotImplemented
    );
    public static readonly ErrorCode GitVersionUnsupported = new(
        501_0008,
        "Git 2.40 or later is required on the Server for this operation.",
        HttpStatusCode.NotImplemented
    );

    public static readonly ErrorCode GitHubBadResponseStatusCode = new(
        502_0001,
        "GitHub returned a bad response status code.",
        HttpStatusCode.BadGateway
    );
    public static readonly ErrorCode OAuthProviderRequestFailed = new(
        502_0002,
        "OAuth provider request failed.",
        HttpStatusCode.BadGateway
    );
    public static readonly ErrorCode ProviderModelDiscoveryFailed = new(
        502_0003,
        "Provider model discovery failed.",
        HttpStatusCode.BadGateway
    );
    public static readonly ErrorCode RemoteSkillFetchFailed = new(
        502_0004,
        "Failed to fetch the remote skill.",
        HttpStatusCode.BadGateway
    );
    public static readonly ErrorCode RemoteSkillResponseInvalid = new(
        502_0005,
        "The remote skill ZIP archive is invalid.",
        HttpStatusCode.BadGateway
    );
    public static readonly ErrorCode GitRemoteOperationFailed = new(
        502_0006,
        "The Git remote operation failed.",
        HttpStatusCode.BadGateway
    );
    public static readonly ErrorCode A2AAgentCardFetchFailed = new(
        502_0008,
        "Failed to fetch the A2A agent card.",
        HttpStatusCode.BadGateway
    );
    public static readonly ErrorCode A2AAgentCardInvalid = new(
        502_0009,
        "The A2A agent card is invalid or declares no supported interface.",
        HttpStatusCode.BadGateway
    );
    public static readonly ErrorCode A2ARemoteAgentRequestFailed = new(
        502_0010,
        "The remote A2A agent request failed.",
        HttpStatusCode.BadGateway
    );
    public static readonly ErrorCode A2ARemoteAgentUnauthorized = new(
        502_0011,
        "The remote A2A agent rejected the configured credentials.",
        HttpStatusCode.BadGateway
    );
    public static readonly ErrorCode A2ARemoteTaskFailed = new(
        502_0012,
        "The remote A2A task did not complete.",
        HttpStatusCode.BadGateway
    );
    public static readonly ErrorCode AcpRegistryUnavailable = new(
        502_0013,
        "The ACP registry could not be read.",
        HttpStatusCode.BadGateway
    );
    public static readonly ErrorCode AcpAgentNotInstalled = new(
        502_0014,
        "The ACP agent is not installed on this server.",
        HttpStatusCode.BadGateway
    );
    public static readonly ErrorCode AcpAgentStartFailed = new(
        502_0015,
        "The ACP agent process could not be started.",
        HttpStatusCode.BadGateway
    );
    public static readonly ErrorCode AcpAgentAuthenticationRequired = new(
        502_0016,
        "The ACP agent requires authentication.",
        HttpStatusCode.BadGateway
    );
    public static readonly ErrorCode AcpAgentRequestFailed = new(
        502_0017,
        "The ACP agent request failed.",
        HttpStatusCode.BadGateway
    );
    public static readonly ErrorCode AcpAgentTurnStopped = new(
        502_0018,
        "The ACP agent stopped the turn before completing it.",
        HttpStatusCode.BadGateway
    );
    public static readonly ErrorCode AcpDownloadFailed = new(
        502_0019,
        "The ACP download failed.",
        HttpStatusCode.BadGateway
    );

    public static readonly ErrorCode DurableExecutionUnavailable = new(
        503_0001,
        "Durable execution is unavailable.",
        HttpStatusCode.ServiceUnavailable
    );
    public static readonly ErrorCode ServerNotInitialized = new(
        503_0002,
        "Server initialization is incomplete or authentication state is unavailable.",
        HttpStatusCode.ServiceUnavailable
    );

    public static readonly ErrorCode A2ARemoteAgentTimeout = new(
        504_0001,
        "The remote A2A agent did not respond in time.",
        HttpStatusCode.GatewayTimeout
    );
    public static readonly ErrorCode AcpAgentTimeout = new(
        504_0002,
        "The ACP agent did not respond in time.",
        HttpStatusCode.GatewayTimeout
    );
}
