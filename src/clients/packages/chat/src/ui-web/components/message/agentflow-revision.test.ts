import assert from "node:assert/strict";
import test from "node:test";

import { getAgentflowRevisionForTarget } from "./agentflow-revision";

test("an active Agentflow revision applies only to the selected flow", () => {
  const activeAgentflow = { agentflowId: "flow-1", agentflowRevision: 7 };

  assert.equal(
    getAgentflowRevisionForTarget(
      { id: "flow-1", type: "agentflow", agentflowRevision: 3 },
      activeAgentflow,
    ),
    7,
  );
  assert.equal(
    getAgentflowRevisionForTarget(
      { id: "flow-2", type: "agentflow", agentflowRevision: 2 },
      activeAgentflow,
    ),
    2,
  );
});

test("a target without a matching active flow uses its selected revision", () => {
  assert.equal(
    getAgentflowRevisionForTarget(
      { id: "agent-1", type: "agent", agentflowRevision: 5 },
      { agentflowId: "flow-1", agentflowRevision: 7 },
    ),
    5,
  );
});
