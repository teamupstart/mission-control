import { Handle, Position, type Node, type NodeProps } from "@xyflow/react";

export type WorkflowCanvasNodeData = {
  kind: "session" | "persona" | "all_pass" | "check" | "session_action" | "end" | "wait_for_ci";
  label: string;
  subtitle: string;
  readOnly: boolean;
  runtimeStatus?: string | null;
  incomingCount?: number;
  outgoingCount?: number;
} & Record<string, unknown>;

export type WorkflowCanvasNode = Node<WorkflowCanvasNodeData>;

/**
 * The port each kind receives on, and the word printed under it.
 *
 * Lookups rather than the chained ternaries these replaced. Those ended in `: "terminal"`,
 * so every kind that was not one of the three named ones was labelled as the End node's
 * port - a fourth kind would have rendered an `activate` handle over the word "terminal".
 */
const INPUT_PORT_LABELS: Record<WorkflowCanvasNodeData["kind"], string> = {
  session: "return for changes",
  persona: "activate",
  all_pass: "result",
  check: "activate",
  session_action: "activate",
  end: "terminal",
  wait_for_ci: "activate",
};

/** The kind as it is printed on the node's own chip. */
const KIND_WORDS: Record<WorkflowCanvasNodeData["kind"], string> = {
  session: "session",
  persona: "persona",
  all_pass: "All-pass Join",
  check: "check",
  session_action: "session action",
  end: "end",
  wait_for_ci: "wait for CI",
};

/** The one shared custom leaf for every workflow node kind. */
export function WorkflowNode({ data }: NodeProps<WorkflowCanvasNode>): React.JSX.Element {
  return (
    <article
      className={`workflow-node workflow-node-${data.kind}`}
      data-node-kind={data.kind}
      // oxlint-disable-next-line jsx-a11y/role-supports-aria-props -- aria-description is a global ARIA 1.3 attribute; the rule's role table predates it.
      aria-description={`${data.incomingCount ?? 0} incoming and ${data.outgoingCount ?? 0} outgoing connections`}
    >
      {data.kind === "session" && <Handle aria-label="Return for changes input" type="target" id="return_for_changes" position={Position.Left} isConnectable={!data.readOnly} />}
      {(data.kind === "persona" || data.kind === "check" || data.kind === "session_action" || data.kind === "wait_for_ci") && <Handle aria-label="Activate input" type="target" id="activate" position={Position.Left} isConnectable={!data.readOnly} />}
      {data.kind === "all_pass" && <Handle aria-label="Result input" type="target" id="result" position={Position.Left} isConnectable={!data.readOnly} />}
      {data.kind === "end" && <Handle aria-label="Terminal input" type="target" id="terminal" position={Position.Left} isConnectable={!data.readOnly} />}
      <span className="workflow-port-label workflow-port-input">
        {INPUT_PORT_LABELS[data.kind]}
      </span>
      <span className="workflow-node-kind">{KIND_WORDS[data.kind]}</span>
      <strong>{data.label}</strong>
      <small>{data.subtitle}</small>
      {data.runtimeStatus && (
        <span className={`workflow-node-runtime wnr-${data.runtimeStatus}`}>
          {data.runtimeStatus.replaceAll("_", " ")}
        </span>
      )}
      {data.kind === "session" && (
        <>
          <Handle aria-label="Submitted output" type="source" id="submitted" position={Position.Right} isConnectable={!data.readOnly} />
          <span className="workflow-port-label workflow-port-submitted">submitted</span>
        </>
      )}
      {(data.kind === "persona" || data.kind === "all_pass" || data.kind === "check" || data.kind === "wait_for_ci") && (
        <>
          <Handle aria-label="Pass output" type="source" id="pass" position={Position.Right} style={{ top: "38%" }} isConnectable={!data.readOnly} />
          <Handle aria-label="Fail output" type="source" id="fail" position={Position.Right} style={{ top: "72%" }} isConnectable={!data.readOnly} />
          <span className="workflow-port-label workflow-port-pass">pass</span>
          <span className="workflow-port-label workflow-port-fail">fail</span>
        </>
      )}
      {/* ONE source handle, and deliberately not a pass/fail pair. An action reports that a
          turn it asked for finished; it does not judge the work, and a `fail` handle here
          would invite a route back to Session asking for a change nobody requested. */}
      {data.kind === "session_action" && (
        <>
          <Handle aria-label="Complete output" type="source" id="complete" position={Position.Right} isConnectable={!data.readOnly} />
          <span className="workflow-port-label workflow-port-complete">complete</span>
        </>
      )}
    </article>
  );
}

export const WORKFLOW_NODE_TYPES: Record<WorkflowCanvasNodeData["kind"], typeof WorkflowNode> = {
  session: WorkflowNode,
  persona: WorkflowNode,
  all_pass: WorkflowNode,
  check: WorkflowNode,
  session_action: WorkflowNode,
  end: WorkflowNode,
  wait_for_ci: WorkflowNode,
};
