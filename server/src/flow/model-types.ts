export interface FlowModel {
  v: 2; purpose: string; botId: string; version: number;             // version = monotonic per bot
  inputsHash: string;                               // deterministic definition and runtime fingerprint
  generatedAt: number; source: 'auto' | 'agent+auto';
  lanes: { id: 'triggers'|'inputs'|'sources'|'steps'|'memory'|'outputs'|'handoffs'; label: string; nodes: FlowNode[]; more: number; emptyText?: string; notes?: string[] }[];  // at most eight nodes (twelve for steps); more counts the rest
  loopBack: { kind: 'repeats' | 'waits'; label: string };
  warnings: string[];                                // e.g. 'No instructions yet'
}
export interface FlowNode {
  id: string;                                        // stable: lane + kind + source id, never random
  order?: number;                                    // stable semantic order assigned by the model builder
  kind: 'schedule'|'routine'|'event'|'message'|'inbound_handoff'|'app'|'mcp'|'knowledge'|'suggested_app'|'suggested_mcp'
      |'watch'|'builtin'|'source'|'learning'|'coordination'|'delivery'|'step'|'skill'|'report'|'files'|'message_out'|'task'|'handoff_to'|'handoff_from'|'loop';
  label: string;                                     // up to 60 characters, word boundary with ellipsis
  detail?: string;                                   // up to 240 characters
  badge?: string;                                    // e.g. 'Suggested', 'Auto', 'Paused'
  logo?: { kind: 'toolkit'|'bot'|'icon'; id: string };
  target: { hash: string; focus?: string };          // deep link, 16.5
  state: 'ok' | 'running' | 'error' | 'paused' | 'attention';
  lastRun?: number | null; nextRun?: number | null; lastError?: string | null; lastStatus?: string;
  lastUsed?: number | null; lastWrite?: number | null; lastEvent?: number | null; lastIngest?: number | null;
  facts?: { label: string; value: string }[];   // additional public configuration and runtime facts
}

export type FlowLaneId = FlowModel["lanes"][number]["id"];
export type { FlowStore, FlowSummaryInput } from "../handoffs/contracts.js";

export interface LayoutBox { id: string; x: number; y: number; w: number; h: number }
export interface FlowLayoutNode extends LayoutBox { laneId: FlowLaneId; kind: 'node' | 'more' | 'empty'; node?: FlowNode; label: string }
export interface FlowLayoutLane extends LayoutBox { label: string; nodes: FlowLayoutNode[] }
export interface LayoutPlan {
  width: number; height: number; mode: 'columns' | 'stacked'; column: { x: number; width: number };
  lanes: FlowLayoutLane[]; nodes: FlowLayoutNode[];
  loopBack: LayoutBox & { label: string; path: string };
}
