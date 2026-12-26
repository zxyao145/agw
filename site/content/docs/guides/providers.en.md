---
title: "Model providers"
description: "Configure providers, models, and model-provider links with accurate limits."
weight: 10
lastmod: 2026-12-26
translationKey: docs/guides/providers
---

Before a custom agent can answer, AGW needs to know which model to use, where to send requests, and how to authenticate. Prepare the API endpoint, model ID, and API key supplied by your model service.

This page covers model configuration in AGW. To use an existing command-line setup, see [External agents]({{< relref "/docs/guides/external-agents" >}}).

## Three configuration objects

A **Provider** describes the endpoint and authentication. A **Model** describes a model and its limits. A **Model Provider** links the two for agent selection. Creating a Model alone does not establish a connection.

1. In **Providers**, open **Create provider**, select the matching protocol, enter the endpoint, and add and enable a credential in **Auth Configs** when the service requires authentication.
2. Switch to the **Models** tab and select the models this Provider serves. For OpenAI Chat Completions or OpenAI Responses (with an enabled `ApiKey` in Auth Configs), or **OllamaNative** (which reads local models and measured context windows without requiring an `ApiKey`), click **Fetch Models** to load the service's model list. For an Anthropic Provider, first create the models manually with **Create model** on the **Models** page, then return to the Provider and select them.
3. Save the Provider. This links each selected model to the Provider as a Model Provider and creates any newly fetched models.
4. On the **Models** page, use **Edit model** to verify each identifier and set **Context window** and **Maximum output** from the limits your service publishes.
5. Select that link in an agent and test it with a short question.

Current protocols include `OpenAIChatCompletions`, `OpenAIResponses`, `Anthropic`, and `OllamaNative`. Compatible services must match the actual protocol; “OpenAI” in a name is not sufficient.

![AGW Desktop: create a Provider with its protocol, endpoint, authentication, and models. No credentials have been entered.](/images/screenshots/provider-create.png)
{caption="AGW Desktop: create a Provider with its protocol, endpoint, authentication, and models. No credentials have been entered."}

## Choose the protocol for your service

The service's API decides the protocol. Check the endpoint path in its documentation:

| Protocol | API it matches | Fetching models |
| --- | --- | --- |
| `OpenAIChatCompletions` | `/chat/completions`, used by most OpenAI-compatible services | Needs an API Key |
| `OpenAIResponses` | `/responses`; required when used with Codex | Needs an API Key |
| `Anthropic` | `/v1/messages`; required when used with Claude Code | Create models manually |
| `OllamaNative` | Ollama's own API | No API Key; also reads context windows |

If a service offers several protocols, create a Provider for each and link them to the same model.

### Example: a local Ollama

1. Download a model on the Ollama host, such as `ollama pull qwen3`. Choose one that supports tool calls.
2. Create a Provider with `OllamaNative` and the address `http://localhost:11434`. No Auth Configs are needed.
3. In the **Models** tab, click **Fetch Models**, select the model, and save.

Enter the address as seen from the Server. When the Server runs in Docker and Ollama on the host, `localhost` is the container itself, so use a host address the container can reach, such as `http://host.docker.internal:11434` with Docker Desktop.

Small models may not call tools reliably. Verify a plain conversation first, then a simple file-reading task.

## Context limits

Each model has length limits. Configure these two values separately:

- **Context window**: the total content a single request can accommodate, including conversation history, the current question, tool results, and the model’s reply.
- **Maximum output tokens**: the maximum length of a single reply. Tokens are units used to measure content length; they are not the same as words or characters.

Both values must be positive integers, and maximum output must be smaller than the context window; the form shows their difference as the **Effective input budget**. Before each model call, a custom agent checks the content it will send against this budget: above 50%, result bodies of older tool calls are removed from the request; above 80%, older message groups are truncated. Both stages keep the 2 most recent message groups, and the conversation history stored in the database is unchanged. External agents manage their own context.

When discovering a model, AGW may fill in `256,000` for the context window and `64,000` for maximum output tokens as defaults. These values do not guarantee that the selected model supports those lengths. Use the limits published by your model service provider. Values that are too high can cause requests to be rejected. If short conversations work but longer ones fail, check these two settings first, then consult the Server logs for the specific error.

Success means an agent completes a conversation. Fix invalid credentials, endpoints, or unavailable models before adding tools. Keep real API keys out of shared prompts and Git files.

## When the connection fails

| Symptom | Check |
| --- | --- |
| 401 or 403 | Whether the API Key is correct, enabled, and allowed to use the model |
| 404 | Whether protocol and address match, including a missing or extra `/v1` |
| No model list | Whether the service has a model list API; otherwise create models on the **Models** page |
| Long conversations fail while short ones work | Whether the context window and maximum output exceed the real limits |
| Errors after setting a thinking level | Whether the model supports it; clear it and retry |

## Implementation and references

- [Provider UI](https://github.com/zxyao145/agw/tree/main/src/clients/packages/providers)
- [Execution behavior](https://github.com/zxyao145/agw/blob/main/src/server/Agw.Agents.Execution/README.md)
