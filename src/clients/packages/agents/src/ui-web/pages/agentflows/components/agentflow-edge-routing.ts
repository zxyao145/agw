import type {
  AgentflowConditionRule,
  AgentflowEdge,
  AgentflowRoutingStrategy,
} from "../../../../types/agentflow";
import type { AgentflowEditorDocument } from "./agentflow-document";

function sortSwitchCases(edges: AgentflowEdge[]): AgentflowEdge[] {
  return edges.sort((left, right) => left.switchCaseOrder - right.switchCaseOrder);
}

export function isUnconditionalWait(edge: AgentflowEdge): boolean {
  return edge.isFanInBarrier && !edge.isSwitchDefault && edge.conditions.length === 0;
}

export function getRegularOutgoingEdges(edges: readonly AgentflowEdge[], sourceNodeId: string) {
  return edges.filter(
    (edge) =>
      edge.sourceNodeId === sourceNodeId && !isUnconditionalWait(edge) && !edge.isSwitchDefault,
  );
}

export function getSwitchCases(edges: readonly AgentflowEdge[], sourceNodeId: string) {
  return sortSwitchCases(getRegularOutgoingEdges(edges, sourceNodeId));
}

function nextSwitchCaseOrder(edges: readonly AgentflowEdge[], sourceNodeId: string) {
  return (getSwitchCases(edges, sourceNodeId).at(-1)?.switchCaseOrder ?? -1) + 1;
}

export function getNewEdgeRouting(document: AgentflowEditorDocument, sourceNodeId: string) {
  const source = document.nodes.find((node) => node.nodeId === sourceNodeId);
  const switchCaseOrder =
    source?.routingStrategy === "switch" ? nextSwitchCaseOrder(document.edges, sourceNodeId) : 0;
  if (source?.kind !== "humanGate") return { switchCaseOrder, choiceId: null };

  const assignedChoices = new Set(
    document.edges
      .filter((edge) => edge.sourceNodeId === sourceNodeId && !edge.isFanInBarrier)
      .map((edge) => edge.choiceId),
  );
  const choice = source.choices.find((item) => !assignedChoices.has(item.choiceId));
  return { switchCaseOrder, choiceId: choice?.choiceId ?? source.choices[0]?.choiceId ?? null };
}

export function renumberSwitchCases(
  document: AgentflowEditorDocument,
  sourceNodeIds?: readonly string[],
): AgentflowEditorDocument {
  const sourceIds =
    sourceNodeIds ??
    document.nodes.filter((node) => node.routingStrategy === "switch").map((node) => node.nodeId);
  const nextOrderByEdgeId = new Map<string, number>();

  for (const sourceNodeId of sourceIds) {
    const cases = getSwitchCases(document.edges, sourceNodeId);
    cases.forEach((edge, index) => nextOrderByEdgeId.set(edge.edgeId, index));
  }

  return {
    ...document,
    edges: document.edges.map((edge) => {
      const switchCaseOrder = nextOrderByEdgeId.get(edge.edgeId);
      return switchCaseOrder === undefined ? edge : { ...edge, switchCaseOrder };
    }),
  };
}

export function setRoutingStrategy(
  document: AgentflowEditorDocument,
  nodeId: string,
  strategy: AgentflowRoutingStrategy,
): AgentflowEditorDocument {
  const nodes = document.nodes.map((node) =>
    node.nodeId === nodeId ? { ...node, routingStrategy: strategy } : node,
  );
  const edges = document.edges.map((edge) => {
    if (edge.sourceNodeId !== nodeId || isUnconditionalWait(edge)) return edge;
    if (strategy === "switch") return edge;
    return { ...edge, isSwitchDefault: false, switchCaseOrder: 0 };
  });

  return strategy === "switch"
    ? renumberSwitchCases({ ...document, nodes, edges }, [nodeId])
    : { ...document, nodes, edges };
}

export function setSwitchDefault(
  document: AgentflowEditorDocument,
  edgeId: string,
): AgentflowEditorDocument {
  const selected = document.edges.find((edge) => edge.edgeId === edgeId);
  if (!selected) return document;

  const siblings = sortSwitchCases(
    document.edges.filter(
      (edge) => edge.sourceNodeId === selected.sourceNodeId && !isUnconditionalWait(edge),
    ),
  );
  let order = 0;
  const edges = siblings.map((edge) => {
    if (edge.edgeId === edgeId) {
      return { ...edge, isSwitchDefault: true, switchCaseOrder: 0, conditions: [] };
    }
    return {
      ...edge,
      isSwitchDefault: false,
      switchCaseOrder: edge.isFanInBarrier && edge.conditions.length === 0 ? 0 : order++,
    };
  });
  const byId = new Map(edges.map((edge) => [edge.edgeId, edge]));
  return { ...document, edges: document.edges.map((edge) => byId.get(edge.edgeId) ?? edge) };
}

export function clearSwitchDefault(
  document: AgentflowEditorDocument,
  edgeId: string,
): AgentflowEditorDocument {
  const selected = document.edges.find((edge) => edge.edgeId === edgeId);
  if (!selected) return document;
  const nextOrder = selected.isFanInBarrier
    ? 0
    : nextSwitchCaseOrder(document.edges, selected.sourceNodeId);

  return {
    ...document,
    edges: document.edges.map((edge) =>
      edge.edgeId === edgeId
        ? { ...edge, isSwitchDefault: false, switchCaseOrder: nextOrder }
        : edge,
    ),
  };
}

export function reorderSwitchCase(
  document: AgentflowEditorDocument,
  edgeId: string,
  targetIndex: number,
): AgentflowEditorDocument {
  const selected = document.edges.find((edge) => edge.edgeId === edgeId);
  if (!selected) return document;

  const cases = getSwitchCases(document.edges, selected.sourceNodeId);
  const currentIndex = cases.findIndex((edge) => edge.edgeId === edgeId);
  if (currentIndex < 0) return document;
  const [moved] = cases.splice(currentIndex, 1);
  cases.splice(Math.max(0, Math.min(targetIndex, cases.length)), 0, moved);
  const orderById = new Map(cases.map((edge, index) => [edge.edgeId, index]));

  return {
    ...document,
    edges: document.edges.map((edge) => {
      const switchCaseOrder = orderById.get(edge.edgeId);
      return switchCaseOrder === undefined ? edge : { ...edge, switchCaseOrder };
    }),
  };
}

export function setFanInBarrier(
  document: AgentflowEditorDocument,
  edgeId: string,
  waiting: boolean,
): AgentflowEditorDocument {
  return {
    ...document,
    edges: document.edges.map((edge) => {
      if (edge.edgeId !== edgeId || edge.isFanInBarrier === waiting) return edge;
      const updatedEdge = { ...edge, isFanInBarrier: waiting };
      if (edge.isSwitchDefault || edge.conditions.length > 0) return updatedEdge;
      return waiting
        ? { ...updatedEdge, switchCaseOrder: 0, choiceId: null }
        : { ...updatedEdge, ...getNewEdgeRouting(document, edge.sourceNodeId) };
    }),
  };
}

export function setEdgeConditions(
  document: AgentflowEditorDocument,
  edgeId: string,
  conditions: AgentflowConditionRule[],
): AgentflowEditorDocument {
  return {
    ...document,
    edges: document.edges.map((edge) => {
      if (edge.edgeId !== edgeId) return edge;
      const next = { ...edge, conditions };
      if (isUnconditionalWait(next)) return { ...next, switchCaseOrder: 0 };
      if (isUnconditionalWait(edge))
        return { ...next, ...getNewEdgeRouting(document, edge.sourceNodeId) };
      return next;
    }),
  };
}

export function removeGateChoice(
  document: AgentflowEditorDocument,
  nodeId: string,
  choiceId: string,
): AgentflowEditorDocument {
  return {
    ...document,
    nodes: document.nodes.map((node) =>
      node.nodeId === nodeId && node.kind === "humanGate"
        ? { ...node, choices: node.choices.filter((choice) => choice.choiceId !== choiceId) }
        : node,
    ),
    edges: document.edges.filter(
      (edge) => !(edge.sourceNodeId === nodeId && edge.choiceId === choiceId),
    ),
  };
}
