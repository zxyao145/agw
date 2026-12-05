import assert from "node:assert/strict";
import test from "node:test";

import {
  getAgentSuggestionQueryParams,
  toCommandSource,
} from "../../../../lib/chat/agent-suggestions.ts";

test("suggestions query targets a single Agent with or without a project", () => {
  assert.deepEqual(
    getAgentSuggestionQueryParams(
      { id: "agent-1", type: "agent", projectId: "project-1" },
      { kind: "agent" },
    ),
    [{ projectId: "project-1", agentId: "agent-1" }],
  );
  assert.deepEqual(
    getAgentSuggestionQueryParams(
      { id: "agent-1", type: "agent", projectId: null },
      { kind: "agent" },
    ),
    [{ agentId: "agent-1" }],
  );
  assert.equal(
    getAgentSuggestionQueryParams(
      { id: "flow-1", type: "agentflow", projectId: "project-1" },
      { kind: "turn-input", agentNodes: [] },
    ).length,
    0,
  );
  assert.deepEqual(getAgentSuggestionQueryParams(null, { kind: "agent" }), []);
});

test("Agentflow turn input returns one query per receiving node", () => {
  assert.deepEqual(
    getAgentSuggestionQueryParams(
      { id: "flow-1", type: "agentflow", projectId: "project-1" },
      {
        kind: "turn-input",
        agentNodes: [
          {
            agentId: "agent-a",
            nodeName: "Writer",
            nodePath: "writer",
            receivesTurnInput: true,
          },
          {
            agentId: "agent-b",
            nodeName: "Reviewer",
            nodePath: "reviewer",
            receivesTurnInput: false,
          },
        ],
      },
    ),
    [
      {
        projectId: "project-1",
        agentId: "agent-a",
        nodeName: "Writer",
        nodePath: "writer",
      },
    ],
  );
});

test("API mode is converted to the discriminated command source", () => {
  assert.deepEqual(
    toCommandSource(
      {
        mode: "system",
        suggestions: [
          { text: "/deploy", description: "Skill", kind: "skill" },
          { text: "/todos_add", description: "Tool · Todo", kind: "tool" },
        ],
      },
      ["custom"],
    ),
    {
      mode: "system",
      suggestions: [
        { text: "/deploy", description: "Skill", kind: "skill" },
        { text: "/todos_add", description: "Tool · Todo", kind: "tool" },
      ],
    },
  );
  assert.deepEqual(toCommandSource({ mode: "claudeCode", suggestions: [] }, ["custom"]), {
    mode: "claudeCode",
    slashCommands: ["custom"],
  });
  assert.deepEqual(toCommandSource({ mode: "unsupported", suggestions: [] }, ["custom"]), {
    mode: "unsupported",
  });
  assert.deepEqual(toCommandSource(undefined, ["custom"]), { mode: "unsupported" });
});
